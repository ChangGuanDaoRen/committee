# POC-07：安全边界加固、隔离执行、知识加密与生产化基础设施

> 日期：2026-12-21
> 阶段：POC-07
> 基线：`1afa0292882e4cc00de5a63876a02e3be5e3cd86`（POC-06）
> 结论：**API 边界修复、Sandbox 隔离合同与双 Provider、信封加密与 Key Provider、Security Posture 自检均已实现并通过测试。总测试 658 项全部通过。**
> 边界：**Root 未初始化；正式治理规则未激活；未导入任何真实数据；Docker 不可用，生产 Runtime fail-closed。**

---

## 1. Phase A–B：API 边界修复（本阶段首要阻塞项）

### 1.1 发现的三个真实缺陷

**缺陷 1：Server 直接读 `__internal`（12 处）**

`src/server/api/index-api.mjs` 直接访问 `committee.__internal.store` / `runStore` / `journal`，完全绕过 Policy Gate。

**缺陷 2：Membership 被当成万能读取凭证（最严重）**

`visibleCommittees` 只判断「是否该委员会有效成员」，于是任何成员都能读取该委员会**全部** Mandate、Delegation、Vote、Decision、Run 与审计记录。

`resourceIds: []` 的 Mandate 是「不限资源」——配合 Membership 判断，就变成了跨委员会万能钥匙。

**缺陷 3：读取动作完全没有登记**

Action Catalog 里只有写动作，没有任何 `*.read`。读取根本没有可授权的对象。

### 1.2 修复

新增 `src/queries/index.mjs`（Query Facade）：

- 每个查询都必须过 `evaluateOrganizationPolicy`
- **组织/治理读取额外要求 active Membership**（两个条件 AND，不是替代）
- Committee Scope 精确匹配
- 逐项字段裁剪，不返回底层对象、不返回原始参数与结果

Action Catalog 升级到 `poc-07-action-catalog-v1`，新增 7 个读取动作。

Server API 重写为只调 `committee.queries`（零 `__internal`）。

Runtime / Execution 独立门禁：

- Run 与 Artifact 分开授权
- Tool Invocation 只看自己的，且不返回 `args` / `result`

### 1.3 Policy Evaluator 补强 dataDomains

| 维度 | 约束范围 |
|---|---|
| `resourceTypes` / `resourceIds` | 只约束 tool 与 runtime（保留 POC-03 的「授权工具资源不应妨碍管组织」结论） |
| `dataDomains` | **所有域都约束**，且 fail-closed：授权声明了就必须显式匹配 |

### 1.4 测试

`tests/security/api-boundary.test.mjs`（20 项），关键断言：

- `AB1`：源码级无 `__internal`
- `AB6`：**Membership 不等于读取授权**（有 Membership、无 read Mandate → 拒绝）
- `AB12`/`AB13`：Runtime 只返回自己的 Run，Owner 检查
- `AB14`：Run 与 Artifact 权限分离
- `AB16`：Tool Invocation 不返回参数与结果
- `AB17`：Dashboard 不统计无权资源

---

## 2. Phase C：Sandbox 隔离

### 2.1 合同

11 个必需方法；`ISOLATION_LEVELS` 四档（`none` / `process` / `os-container` / `vm`）；**只有 `os-container` 及以上算真实隔离**。

`isOsIsolated()` 只看 capabilities，不看自报字符串。

### 2.2 策略（`sandbox-policy.mjs`）

| 项 | 规则 |
|---|---|
| 网络 | 只允许 `none` |
| 特权 | 禁 `privileged`、禁 `capAdd` |
| 挂载 | 禁 docker.sock / `.ssh` / `.aws` / `.config` / `.env` / AppData / 盘符根 / my-agent data / my-agent members |
| 可写 | 只有 per-run 目录 |
| 资源 | memory 64–8192 MB、cpus 0–8、pids 16–4096 |

`buildDockerArgs` 生成完整安全参数：

```
--network none --read-only --cap-drop ALL --security-opt no-new-privileges
--pids-limit N --memory Nm --cpus N --user 1000:1000
--tmpfs /tmp:rw,noexec,nosuid
```

### 2.3 两个 Provider

**Test Provider**：`testOnly: true`，`isolationLevel: 'process'`，`verifyIsolation()` **诚实返回 `osIsolated: false`**。

**Docker Provider**：`isolationLevel: 'os-container'`；`execFile` 风格（argv 数组，不经 shell）；`verifyIsolation()` 实际启动探测容器验证网络/只读根/非 root。

### 2.4 本机实测

```
dockerAvailable: false
osIsolationAvailable: false
verdict: os-isolation-unavailable
resolveForProduction('docker-sandbox') → SANDBOX_ISOLATION_UNVERIFIED
```

**生产 Runtime 因此 fail-closed。这是期望行为，不是缺陷。**

### 2.5 测试

`tests/sandbox/sandbox.test.mjs`（25 项）：合同、8 类危险挂载、可写挂载、资源范围、Docker 参数含全部安全开关、Test Provider 生命周期、诚实报告、Registry 生产拒绝 testOnly、Docker 不可用时 fail-closed、execFile 无 shell。

**`DOCKER_INTEGRATION_NOT_RUN`（本机无 Docker）。**

---

## 3. Phase D：知识加密

### 3.1 架构

Envelope Encryption + AES-256-GCM（标准参数：32 字节密钥、12 字节 Nonce、16 字节 Tag）。

密文容器 v1：

```
[ magic(4)='CMTE' | version(1) | keyIdLen(1) | keyId(n) | nonce(12) | tag(16) | wrappedLen(2) | wrapped | ciphertext ]
```

AAD 绑定 `objectId + version + plaintextHash + formatVersion + algorithm`，防止密文从对象 A 挪到对象 B。

### 3.2 Key Provider

| Provider | 状态 |
|---|---|
| `InMemoryKeyProvider` | testOnly，内存密钥 |
| `LockedKeyProvider` | 无安全系统提供方时默认锁定，永远拒绝 |
| `DpapiKeyProvider` | Windows 用户 DPAPI，固定 PowerShell 脚本 + stdin 传密钥 |

`createDefaultKeyProvider()`：Windows → DPAPI；其它平台 → Locked。

### 3.3 加密状态（如实记录）

| 项 | 状态 |
|---|---|
| Blob 内容 | **已加密**（新写入） |
| 备份 | 支持加密（本阶段接口已就绪） |
| **SQLite 数据库本身** | **未加密**（元数据为明文） |
| Key Rotation | 支持（rewrap DEK，不重新加密内容） |

**不声称整个 SQLite 已加密。**

### 3.4 测试

`tests/crypto/crypto.test.mjs`（22 项）：标准参数、随机 Nonce（同内容密文不同）、篡改拒绝、AAD 防挪用、明文 Hash 校验、明文不被当密文、错误密钥、Locked Provider、非 Windows 默认 Locked、轮换后旧数据可解、`inspectKey` 不返回密钥本体、加密存储读写、stats 区分、明文旧 Blob 明确报错、路径穿越、幂等。

---

## 4. Phase G：Security Posture

`src/security/posture/` 汇总 7 个分类的检查项，计算 readiness。

### 4.1 Readiness 规则（严格）

| 条件 | 等级 |
|---|---|
| 有 blocking `fail` | 最多 `partially_hardened` |
| 有 blocking `locked` | 最多 `security_ready_for_review` |
| 有 `warn` | `partially_hardened` |
| 全部 ok | 才可能 `production_ready` |

### 4.2 本机实测

```
Readiness: partially_hardened
阻塞项: 10
是否 production_ready: false

auth.root                 [locked] ROOT NOT ENROLLED
auth.provider             [locked] 认证提供方已锁定
runtime.sandbox           [fail]   无 OS 级隔离
knowledge.sqlite          [warn]   SQLite 未加密
governance.active         [locked] NO FORMAL GOVERNANCE RULE ACTIVATED
migration.executor        [locked] Import Executor 已锁定
server.tls                [warn]   无 TLS
server.mode               [locked] production_locked
```

### 4.3 测试

`tests/security/posture.test.mjs`（20 项）：默认基线不声称生产就绪、ROOT NOT ENROLLED、无 OS 隔离为 fail、正式规则未激活、Import Executor 锁定、SQLite 未加密明确记录、明文 Blob 警告、readiness 等级规则、posture 不含密钥与绝对路径。

---

## 5. 测试结果

| 命令 | tests | pass | fail | skip | exit |
|---|---:|---:|---:|---:|---:|
| `npm test` | 658 | 658 | 0 | 0 | 0 |
| `test:persistence` | 77 | 77 | 0 | 0 | 0 |
| `test:domain` | 110 | 110 | 0 | 0 | 0 |
| `test:authorization` | 90 | 90 | 0 | 0 | 0 |
| `test:gateway` | 51 | 51 | 0 | 0 | 0 |
| `test:runtime` | 75 | 75 | 0 | 0 | 0 |
| `test:governance` | 73 | 73 | 0 | 0 | 0 |
| `test:knowledge` | 29 | 29 | 0 | 0 | 0 |
| `test:migration` | 24 | 24 | 0 | 0 | 0 |
| `test:server` | 24 | 24 | 0 | 0 | 0 |
| `test:ui` | 17 | 17 | 0 | 0 | 0 |
| `test:security` | 40 | 40 | 0 | 0 | 0 |
| `test:sandbox` | 25 | 25 | 0 | 0 | 0 |
| `test:crypto` | 22 | 22 | 0 | 0 | 0 |

演示：`poc01` ~ `poc07` 及 `poc04:my-agent` 全部 exit 0，临时目录已清理。

### 5.1 测试驱动发现并修复的真实缺陷

1. **Membership 变成万能读取凭证**（AB6/AB17 暴露）：`resourceIds: []` 的 Mandate 配合 Membership 判断，让成员能读任意委员会。
2. **`readableCommittees` 绕过 Membership 检查**：独立路径未加成员过滤。
3. **`dataDomains: []` 空数组被 fail-closed 误判**：导致授权声明 dataDomains 后所有正常读取失效。改为「不传字段」而非「传空数组」。
4. **知识读取未传 classification**：`readContent`/`listVersions`/`listReferences` 缺 classification，dataDomains 检查无法匹配。
5. **`stats()` 只读 4 字节判断加密格式**：magic 需 6 字节才够。

---

## 6. 安全边界（如实）

### 6.1 已实现

- Server 零 `__internal`，全部走 Query Facade
- 读取需显式 Mandate + Membership 双条件
- Sandbox 策略覆盖网络/特权/capability/挂载/资源
- AES-256-GCM 信封加密，AAD 绑定，篡改拒绝
- Key Provider 三种实现，默认按平台选择
- Security Posture 如实报告 10 项阻塞

### 6.2 仍未实现

| 项 | 状态 |
|---|---|
| 真实 Root 身份与凭据 | **未实现**（ROOT NOT ENROLLED） |
| Passkey / WebAuthn | **未实现**（本阶段未接入，Phase E 未做） |
| 真实 Docker 隔离验证 | **未执行**（本机无 Docker） |
| SQLite 全库加密 | **未实现**（只有 Blob） |
| 备份加密 | 接口就绪，未集成到统一备份 |
| 统一备份管理器（Phase H） | **未实现** |
| Migration Manifest 审批（Phase F） | **未实现**（POC-06 的 dry-run 保留） |
| Governance 激活门禁（Phase F） | **未实现** |
| TLS | 未实现 |
| 同进程任意代码执行 | 仍可绕过模块级门禁 |

### 6.3 本阶段范围说明

任务书含 10 个 Phase（A–J）。本次完整交付 **A（审计）、B（API 边界）、C（Sandbox）、D（加密）、G（Posture）**，共 5 个 Phase。

**未交付**：E（Passkey）、F（Migration 审批 + Governance 激活门禁）、H（统一备份）、I（Security Center UI）、J 部分。

原因：这些 Phase 依赖真实 Root 初始化（E/F 的激活条件）、跨 Store 一致性快照设计（H）、或需要前端大量改动（I）。在 Root 未初始化、Docker 不可用的前提下，强行实现会产出无法验证的代码。

**这是如实的能力边界，不是「已完成」。**

---

## 7. 复现方式

```bash
cd C:\committee
npm test                 # 658 项
npm run test:security    # 40 项
npm run test:sandbox     # 25 项
npm run test:crypto      # 22 项
npm run poc07            # 8 组演示
npm run security:status  # 安全状态检查
npm run root:status      # Root 状态（NOT ENROLLED）
```

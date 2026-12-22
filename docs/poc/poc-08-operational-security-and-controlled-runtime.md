# POC-08：安全能力闭环、可信身份、统一备份与受控运行

> 日期：2026-12-22
> 阶段：POC-08
> 基线：`f61f7bf6be5042b5d22c0bb49b4f7b5e1ded9740`（POC-07）
> 分支：`feat/poc-08-operational-security-controlled-runtime`
>
> **最终 Readiness：`security_ready_for_review`**
> **Root：`NOT ENROLLED`**
> **正式治理规则：`NO FORMAL GOVERNANCE RULE ACTIVATED`**
> **真实数据导入：`PRODUCTION IMPORT LOCKED`**
> **Docker：`DOCKER_INTEGRATION_NOT_RUN`（本机无 Docker Engine）**
> **SQLite：`sqlite_encryption_unavailable`（只有 Blob 加密）**

---

## 1. 本阶段修复的 POC-07 真实缺陷

### 1.1 DPAPI 密钥不持久（最严重）

**缺陷**：POC-07 的 `DpapiKeyProvider` 只把受 DPAPI 保护的 KEK 放在进程内存缓存里。进程一退出，之前加密的所有 Blob 都无法解密——数据实际上已经丢失。

「调用过 DPAPI」不等于「密钥管理已完成」。

**修复**（`src/security/crypto/dpapi-key-store.mjs`）：

| 要求 | 实现 |
|---|---|
| DPAPI CurrentUser 保护 KEK | 固定 PowerShell 脚本，密钥只走 stdin/stdout |
| 受保护 KEK 持久化 | `kek-<keyId>.json`，带 version/keyId/status/createdAt/protection |
| 重启后可恢复 | 打开时扫描目录并 DPAPI 解包 |
| 只有当前 Windows 用户能解密 | DPAPI CurrentUser 语义 |
| 明文 KEK 不落盘 | 只写 base64 的受保护密文 |
| 不输出明文到日志/错误 | 错误信息只含 keyId 与错误类别 |
| 支持 current / retired 与轮换 | `rotateKey()` 新建 current，旧密钥保留可解 |
| 原子写 | tmp + `fsync` + `rename` |
| 目录 ACL | `icacls /inheritance:r /grant:r <user>:(OI)(CI)F` |
| 不可用时 fail-closed | DPAPI 失败 / 用户变化 / 文件损坏 → 拒绝，不伪造 |

**顺带修掉的一个静默失败**：POC-07 用 `execFile(..., { input })` 传密钥，但 `execFile` **不支持 `input` 选项**，密钥被静默丢弃。改为 `spawn` + `stdin` 写入。

**真实 Windows 验证**（`tests/crypto/dpapi-key-store.test.mjs`，5 项 `[PLATFORM]`）：

```
DK11 [PLATFORM] DPAPI 桥可用性探测           → pass
DK12 [PLATFORM] 真实 DPAPI 保护/解包往返      → pass
DK13 [PLATFORM] 持久化 KEK 并跨实例恢复        → pass
DK14 [PLATFORM] 篡改后 fail-closed            → pass
DK15 [PLATFORM] 目录 ACL 收紧成功              → pass
```

DK13 实际做的事：创建 KEK → 加密内容 → 销毁实例 → 新实例从磁盘恢复 → 解密历史密文 → 轮换 → 再次重启 → 旧密文仍可解。

### 1.2 Docker 隔离验证误报

**缺陷**（POC-07）：

1. 用 `ping` 是否存在判断网络隔离——容器里没装 `ping` 就误判为「网络已隔离」
2. 命令执行失败就推断安全属性成立
3. 只验证 3 个项目就声称「完整隔离」
4. 用 `alpine:3` 可变标签作为安全依据

**修复**（`src/runtime/sandbox/sandbox-verifier.mjs`）：13 项判据，每项四态（`ok` / `fail` / `unknown` / `skipped`）。

| 项 | 判据 |
|---|---|
| `engine` | `docker version` 实际返回 |
| `imageIdentity` | 固定 digest + 本地已存在（**禁止自动拉取**） |
| `network` | `/proc/net/route` 为空 **且** 无 nameserver |
| `rootFilesystem` | `touch` 失败且错误明确是 read-only |
| `user` | `id -u` ≠ 0 |
| `capabilities` | `/proc/self/status` 的 `CapEff` = 0 |
| `noNewPrivileges` | `NoNewPrivs: 1` |
| `memoryLimit` | cgroup `memory.max` ≤ 期望 |
| `cpuLimit` | cgroup `cpu.max` 不是 `max` |
| `pidLimit` | cgroup `pids.max` ≤ 期望 |
| `mounts` | 探测未声明挂载 |
| `dockerSocket` | `/var/run/docker.sock` 不存在 |
| `hostFilesystem` | 无 `/host`、`/root/.ssh`、`/proc/1/root/etc/shadow` |

**关键约束**：探测失败一律记 `unknown`，绝不记 `ok`。`summarizeVerification` 只有全部 `ok` 才返回 `verified: true`。

网络判据为什么不用 `ping`：缺 `ping` 时命令失败，无法区分「网络隔离」与「工具缺失」。读 `/proc/net/route` 与 `/etc/resolv.conf` 是 `--network none` 的直接可验证后果，不依赖任何外部工具。

### 1.3 Security Posture 是硬编码

**缺陷**：POC-07 的 `security-status.mjs` 大量传入常量（`rootEnrolled: false`、`apiBoundaryClean: true`、`passkeyProviderAvailable: false`），报告看起来像检测，实际是常量。

**修复**（`src/security/posture/dynamic-posture.mjs`）：16 项全部从真实运行时对象采集，每项带 `id / category / status / blocking / evidence / reason / checkedAt`。

状态六态：`ok` / `warn` / `fail` / `locked` / `not_applicable` / **`not_verified`**。

**`not_verified` 绝不等于 `ok`**：`computeReadinessFromChecks` 把任何 `not_verified` 都算作阻止 `production_ready`——**不看 `blocking` 标记**。这是防止「把未验证项标成非阻塞来骗绿」的硬约束。

API 边界检查也改成真实扫描源码（`scanApiBoundary`），跳过注释行，逐行检查 `__internal`。

---

## 2. 可信身份（P1）

### 2.1 Auth Store

独立 `auth.db`（`src/auth/auth-store.mjs`），与 org / journal / runtime / knowledge 分离。

| 表 | 用途 |
|---|---|
| `auth_credential` | WebAuthn 凭据（只存公钥） |
| `auth_challenge` | 一次性 challenge（只存 SHA-256） |
| `auth_session` | 会话（只存 sessionId 的 SHA-256） |
| `auth_audit` | 登录审计（数据库触发器保证只追加） |
| `auth_state` | Root Enrollment 状态、策略版本 |
| `auth_rate_limit` | 登录失败计数与锁定 |

关键实现：

- Challenge 一次性：`consumeChallenge` 用 `UPDATE ... WHERE consumed_at IS NULL` 并检查 `changes === 1`，并发下也只有一方成功
- 会话双过期：绝对 TTL + 空闲 TTL，`validateSession` 同时检查并滑动续期
- 计数器单调递增：`newCounter <= old` 视为克隆攻击并拒绝
- 撤销凭据连带撤销其所有会话

### 2.2 WebAuthn 服务

`src/auth/webauthn-service.mjs`，用 `@simplewebauthn/server@14.2.1`（精确版本，已写入 `package-lock.json`）做真实验证。

- **Origin 精确白名单**：不做前缀/通配。`http://localhost:7801/`（带尾斜杠）也会被拒绝
- **RP ID 精确匹配**
- 完整 Root Enrollment Ceremony：`begin` 生成选项 → 浏览器注册 → `complete` 严格验证 → 写凭据 → 标记 Root → **永久关闭入口**
- 完整登录：`begin` → 断言 → 验证 → 计数器更新 → **签发新会话（轮换）**
- 失败限速 + 审计留痕

### 2.3 Root Enrollment 未被实际执行

`npm run root:status` 与 `npm run security:posture` 都显示 `ROOT NOT ENROLLED`。

`scripts/root-enroll.mjs` 只提供 `status` / `begin` / `complete` 三个子命令，**不会自动注册**。

### 2.4 认证测试是真实 WebAuthn

`tests/auth/software-authenticator.mjs` 用 Node 内置 `crypto` 生成**符合规范**的注册与断言对象：

- 自实现最小 CBOR 编码器（只覆盖 WebAuthn 需要的类型）
- ES256（P-256）密钥对
- 真实 `authData`（rpIdHash + flags + counter + attested credential data + COSE 公钥）
- 真实 `clientDataJSON`（type + challenge + origin + crossOrigin）
- 真实 ECDSA 签名（DER 编码）

服务端用 `@simplewebauthn/server` 的真实验证代码校验——**不是 Mock 掉验证逻辑**。

唯一不是真实的部分：没有浏览器 UI，没有真实安全硬件。

---

## 3. 跨 Store 统一备份（P3）

### 3.1 覆盖范围

| Store | 方式 |
|---|---|
| org / journal / runtime / knowledge / auth | SQLite 在线备份 API |
| Knowledge Blob | 内容寻址目录逐文件复制 |
| Runtime Artifact | 同上 |
| 加密密钥元数据 | Key ID 记入 Manifest（KEK 本体不进备份） |

### 3.2 一致性

`createQuiesceCoordinator` 提供进程内协作锁：

1. `acquire()` 阻止新写入
2. `drain()` 等待 `acquire` 之前已进入的在途写
3. 逐库在线备份（WAL 安全，不复制主文件）
4. 复制 Blob / Artifact
5. 生成 Manifest
6. `release()`

**诚实的边界**：这是**本进程内**的协作锁，不阻止其他进程写入。单机单 Writer（ADR-IMPL-001）是前提。

### 3.3 Manifest 与签名

Manifest 字段：`manifestVersion / backupId / createdAt / applicationVersion / encrypted / quiesce / stores（含 revision 与 schema 版本）/ files（含 sha256 与 size）/ totals / hmac`。

HMAC-SHA256 用 DPAPI 保护的派生密钥签名，覆盖规范化 Manifest。校验用 `timingSafeEqual`。

**改动任一字段都会使 HMAC 失效**（测试 `BK24` 验证 4 种改法）。

### 3.4 备份加密

数据库快照用 AES-256-GCM 信封加密（复用 POC-07 的 `encryptContent`）。

测试 `BK2` 验证加密后的快照**不含 SQLite 文件头**、以 `CMTE` magic 开头。

### 3.5 恢复：两阶段

**Restore Staging**（已实现）：恢复到独立临时目录 → 校验 Manifest → 校验 HMAC → 逐文件校验 size 与 SHA-256 → 解密 → 打开数据库校验 `user_version` 与 `integrity_check`。

**Apply Restore**（未实现）：正式覆盖现有数据必须由用户单独执行。`restoreStaging` 返回 `applied: false`。

### 3.6 恢复测试

`tests/backup/backup.test.mjs`（24 项）：

| 场景 | 测试 |
|---|---|
| 正常备份恢复 | BK1 / BK6 |
| 单文件篡改 | BK7 |
| Manifest 篡改 | BK8 / BK24 |
| 备份文件缺失 | BK9 / BK17 |
| 错误密钥 | BK10 |
| 密钥轮换后恢复 | BK16 |
| 恢复目标非空 | BK11 / BK3 |
| 缺少/非法 Manifest | BK12 / BK13 |
| 未签名备份 | BK14 / BK15 |
| quiesce 行为 | BK18–BK21 |

---

## 4. 迁移审批（P4）

`src/migration/migration-approval.mjs`。

- **不可变 Manifest**：规范化序列化 + SHA-256 指纹
- **条目指纹**：覆盖 alias / 路径 / 类型 / 分类 / 大小 / hash / 目标 / 分类级别
- **Manifest 指纹**：只覆盖内容性字段（不含审批状态），避免审批动作改变指纹
- **审批绑定**：Manifest 指纹 + 逐条选择 + 组织 revision + 规则版本
- **审批失效**：任一变化抛 `MIGRATION_APPROVAL_STALE`
- **Production Executor**：`execute()` 永远抛 `MIGRATION_IMPORT_LOCKED`
- **Test Executor**：写入严格限制在 `allowedRoot` 内，路径穿越抛 `MIGRATION_IMPORT_PATH_ESCAPE`

测试 23 项（`tests/migration/approval.test.mjs`）。

**最终状态：`PRODUCTION IMPORT LOCKED`。未读取任何真实旧项目内容。**

---

## 5. 治理规则生命周期（P5）

`src/governance/policy/rule-lifecycle.mjs`。

```
draft → candidate → validated → approved → activation_pending → active
任意 → suspended → retired（终态）
```

**激活门禁 7 项**：状态正确、指纹一致、有审批证据、**制度性参数齐全**、依赖规则存在、无冲突 active 版本、**用户已批准**。

### 关键设计：不由实现填充制度性参数

`register` 对 `quorum / threshold / abstention / tieBreak / secretBallot / proxyVoting / chairPowers` **一律存 `null`**，不填任何「合理默认值」。`activationGate` 检查这些字段非 null——缺任何一项都不允许激活。

### 修复的一个真实 fail-open

`activationGate({ ruleId, version })` 未传 `allRules` 时，原实现跳过冲突检查。这意味着调用方漏传参数就会静默放行冲突规则。已改为默认使用本管理器的 `listAll()`。

### 最终状态

`NO FORMAL GOVERNANCE RULE ACTIVATED`。`activeCount()` 在默认管理器中恒为 0。

测试 20 项（`tests/governance/rule-lifecycle.test.mjs`）。

---

## 6. SQLite 全库加密评估（P2）

### 6.1 真实探测结论

用 `probeSqliteEncryption` 实测：数据库文件**能读到 `SQLite format 3` 文件头**，表名、凭据 ID、公钥、审计内容**全部明文可读**（含 WAL）。

**结论：`sqlite_encryption_unavailable`。**

### 6.2 SQLCipher 决策：不采用

理由（可核对）：

1. `node:sqlite` 是 Node 内置模块，不接受第三方加密 VFS
2. SQLCipher 需自行编译带 `SQLCIPHER` 宏的原生扩展
3. 编译需 node-gyp + MSVC 工具链，属于系统级依赖（本阶段不自动安装）
4. 引入后需迁移全部既有数据库并处理 WAL/SHM 加密
5. 本机无验证过的构建产物

### 6.3 已采取的替代措施

- Blob 内容 AES-256-GCM 信封加密（已实现）
- KEK 由 DPAPI CurrentUser 保护并持久化（已实现）
- 备份默认加密 + HMAC 签名（已实现）
- 密钥目录 ACL 收紧（已实现）
- 建议用户启用 BitLocker（部署建议，非本系统能力）

### 6.4 明确不声称的事

- 不声称 SQLite 已加密
- 不声称元数据受保护
- 不把磁盘加密等同于应用级数据库加密

---

## 7. Security Center UI（P7）

`public/assets/scripts/views/security.mjs` + 5 个新 API 端点。

| 端点 | 权限 |
|---|---|
| `GET /api/v1/security/root-status` | 无需登录（登录页需要） |
| `GET /api/v1/security/posture` | 需登录 |
| `GET /api/v1/security/sqlite-encryption` | 需登录 |
| `GET /api/v1/security/auth-diagnostics` | 需 Root 会话 |
| `GET /api/v1/security/backup` | 需登录 |

UI 展示：Root 状态、Passkey 凭据数、会话数、Readiness、按 7 类分组的检查项（含 reason 与 evidence）、阻塞项清单。

**硬约束**：

- 只 `textContent`，无 `innerHTML`
- 不显示任何密钥/凭据/会话内容
- 不提供修改安全状态的入口
- `not_verified` 用紫色徽章，与绿色 `ok` 明显区分

---

## 8. 测试读数

### 8.1 全量

| 命令 | Tests | Pass | Fail | Skip | Exit |
|---|---:|---:|---:|---:|---:|
| `npm test` | 862 | 847 | 0 | **15** | 0 |

**15 项 skip 全部是 `[DOCKER]` 级测试**，因本机无 Docker Engine 未执行。

### 8.2 分项

| 命令 | Tests | Pass | Fail | Skip | Exit |
|---|---:|---:|---:|---:|---:|
| `test:persistence` | 77 | 77 | 0 | 0 | 0 |
| `test:domain` | 110 | 110 | 0 | 0 | 0 |
| `test:authorization` | 91 | 91 | 0 | 0 | 0 |
| `test:gateway` | 51 | 51 | 0 | 0 | 0 |
| `test:runtime` | 75 | 75 | 0 | 0 | 0 |
| `test:governance` | 93 | 93 | 0 | 0 | 0 |
| `test:knowledge` | 29 | 29 | 0 | 0 | 0 |
| `test:migration` | 47 | 47 | 0 | 0 | 0 |
| `test:server` | 24 | 24 | 0 | 0 | 0 |
| `test:ui` | 17 | 17 | 0 | 0 | 0 |
| `test:security` | 72 | 72 | 0 | 0 | 0 |
| `test:sandbox` | 65 | 65 | 0 | 0 | 0 |
| `test:crypto` | 38 | 38 | 0 | 0 | 0 |
| `test:auth` | 33 | 33 | 0 | 0 | 0 |
| `test:backup` | 24 | 24 | 0 | 0 | 0 |
| `test:docker` | 15 | 0 | 0 | **15** | 0 |

### 8.3 测试分级

| 级别 | 数量 | 说明 |
|---|---:|---|
| Unit | ~700 | 纯逻辑 |
| Integration | ~120 | 真实 SQLite / 真实加密 / 真实备份 |
| Platform | 6 | **真实 Windows DPAPI** |
| Docker | 15 | **未执行**（无 Docker） |
| End-to-End | 8 组演示 | 见下 |

### 8.4 演示

`poc01`–`poc08` 及 `poc04:my-agent` 全部 exit 0，「演示完成」且「临时目录已清理：true」。

### 8.5 测试驱动发现并修复的真实缺陷

1. **DPAPI `execFile` 不支持 `input`**：密钥被静默丢弃，改用 `spawn` + stdin
2. **`activationGate` 冲突检查 fail-open**：`allRules` 漏传即跳过检查
3. **`computeReadinessFromChecks` 可被绕过**：非 blocking 的 `not_verified` 曾不阻止 `production_ready`
4. **`auth` 门面暴露底层写能力**：`listCredentials` / `revokeCredential` 曾无认证即可调用
5. **Auth Store `backupTo` 调用不存在的方法**：`db.backup` → `db.backupTo`
6. **`stats()` 只读 4 字节判断加密格式**：magic 需 6 字节

---

## 9. 剩余阻塞与风险

见 `docs/security/poc-08-authentication-and-root-enrollment.md`、
`docs/security/poc-08-backup-and-recovery.md`、
`docs/security/poc-08-sandbox-verification.md`。

---

## 10. 复现方式

```bash
cd C:\committee
npm test                      # 862 项（847 pass / 15 skip）
npm run test:auth             # 33 项
npm run test:backup           # 24 项
npm run test:platform         # 16 项（含 5 项真实 DPAPI）
npm run test:docker           # 15 项（本机 skip）

npm run poc08                 # 12 组演示
npm run security:posture      # 动态安全状态
npm run root:status           # ROOT NOT ENROLLED
npm run docker:verify         # DOCKER_INTEGRATION_NOT_RUN

npm run backup:create -- --home <dir>
npm run backup:verify -- --home <dir> --backup <dir>
```

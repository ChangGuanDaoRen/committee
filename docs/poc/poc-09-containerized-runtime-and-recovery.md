# POC-09：受控 Runtime 容器化、可靠恢复与运行运维闭环

> 日期：2026-12-22
> 基线：`2965b4be2c6584793caf840ba8a83d2630388161`（POC-08）
> 分支：`feat/poc-09-containerized-runtime-recovery-operations`
>
> **最终 Readiness：`security_ready_for_review`**
> **Root：`NOT ENROLLED`**
> **正式治理规则：`NO FORMAL GOVERNANCE RULE ACTIVATED`**
> **真实数据导入：`PRODUCTION IMPORT LOCKED`**
> **Docker：`DOCKER_INTEGRATION_NOT_RUN`（本机无 Docker Engine）**
> **Worker 容器化：`implemented_not_verified`**
> **SQLite：`sqlite_encryption_unavailable`**

---

## 1. P0 审计发现并修复的两个真实缺陷

### 1.1 RunRequested 与 Outbox 非原子（产生僵尸 Run）

**缺陷**：POC-08 的 `startRun` 先 `appendEvents`（自带事务，立即提交），
再 `putOutbox`（另一个事务）。中间崩溃就留下「有 Run 无 Outbox」的僵尸 Run：

- 永远不会被派发
- 永远不会到终态
- Recovery 也无从判断它该不该跑（没有派发证据，但又不能确定从未派发）

**修复**：`run-store.mjs` 新增 `appendEventsWithOutbox()`，
事件与 Outbox 在**同一事务**提交，任一失败整体回滚。

证据：`tests/runtime/outbox-dispatcher-recovery.test.mjs` OB1–OB4
（含 OB2「Outbox 写入失败时 Run 事件整体回滚」、OB3「事件写失败时 Outbox 不落库」）。

### 1.2 `buildDockerArgs` 完全不校验挂载（fail-open，最严重）

**缺陷**：POC-07 的 `buildDockerArgs` 直接遍历 `mounts` 拼参数，不做任何检查。
任何调用方只要绕过 `validateSandboxRequest`，就能把 `/var/run/docker.sock`
挂进容器——等于把宿主机 root 交出去。

**修复**：`buildDockerArgs` 自己先调 `validateSandboxRequest`，不合规直接抛错，
不再假设调用方校验过。

证据：`tests/docker/docker-worker-adapter.test.mjs` DW8（docker.sock / .ssh / 盘根逐个断言被拒）。

---

## 2. P1 Runtime Outbox 与崩溃恢复

### 2.1 Outbox 状态机（DB schema v1 → v2）

```
pending → claimed → dispatching → delivered → acknowledged
异常：retryable / blocked / outcome_unknown / dead_letter
```

新增列：`request_fingerprint` / `lease_until_ms` / `claimed_by` / `claimed_at` /
`container_id` / `worker_pid` / `dispatched_at` / `acknowledged_at`。

老库（v1）打开时自动 `ALTER TABLE` 补列。

### 2.2 原子认领与 Lease

| 方法 | 语义 |
|---|---|
| `claimOutbox` | 条件 UPDATE + `changes` 检查；并发下只有一方成功 |
| `claimNextOutbox` | 按 `created_at` FIFO 取待处理命令 |
| `listExpiredLeases` | 按 `lease_until_ms` 列出过期认领 |
| `updateOutboxDispatch` | 写容器/Worker 身份与时间戳 |

### 2.3 Dispatcher

`src/runtime/dispatcher.mjs`：

- 只处理已持久化 Outbox，不直接调 `adapter.startRun`
- Adapter 缺失 → `blocked` + `RunFailed` 事件
- 派发抛错 → `outcome_unknown` + `RunOutcomeUnknown` 事件，**禁止自动重试**
- 派发成功 → `delivered` + `RunAccepted`，记录容器 ID
- `reconcileAcknowledged`：把已终态 Run 的 Outbox 收尾

### 2.4 RunRecoveryManager

`src/runtime/run-recovery-manager.mjs`，五种决策：

| 决策 | 触发条件 | 动作 |
|---|---|---|
| `terminal_reconciled` | Run 已终态 | 只收尾 Outbox，**不改判 Run** |
| `mark_outcome_unknown` | 已有 outcome_unknown 或 Worker 已死 | 标记不确定，**不重试** |
| `retry_safe_dispatch` | **无任何派发证据** | 唯一允许自动重试的情况 |
| `require_manual_review` | blocked / dead_letter / 探测不确定 | 人工 |
| `resume_monitoring` | Worker 仍存活 | 继续观察，不重复派发 |

**核心原则：Lease 过期不等于可以安全重复执行。**
Worker 已死时可能已经产生了副作用（模型已调用、工具已执行），
因此必须进 `outcome_unknown`，不能自动重跑。

证据：OB18–OB28，含 OB21「Worker 已死时标记 outcome_unknown（不重试）」、
OB26「apply 不会把不确定 Run 改成终态」。

### 2.5 工具调用幂等

POC-03 的 Tool Gateway 不变量全部保留：
双门禁（Organization ∧ Technical）、审批、一次性 Permit、Journal。
Dispatcher 不绕过 Gateway，也不生成新 Permit。

---

## 3. P2 Docker Worker 容器化

### 3.1 架构

```
Runtime Service → Dispatcher → DockerWorkerAdapter → ContainerLauncher
  → Docker 容器（只跑 bridge/worker.mjs）→ stdin/stdout Bridge
  → Parent Tool Gateway
```

**选择 Docker CLI + stdio 而非挂 socket**：

- 容器内不需要 docker CLI
- 不需要挂 `/var/run/docker.sock`
- Parent 完全掌控容器生命周期
- 复用 POC-04 的 Bridge Protocol

### 3.2 组件

| 文件 | 职责 |
|---|---|
| `docker-worker-adapter.mjs` | 实现 Runtime Adapter 合同（11 必需方法） |
| `container-launcher.mjs` | 容器参数构造与生命周期 |
| `workspace-manager.mjs` | 每 Run 独立 workspace + 配额 + Artifact 收集 |
| `build-context.mjs` | 从 my-agent 构造最小构建上下文 |
| `image-manifest.mjs` | 镜像供应链记录 |

### 3.3 容器安全参数

全部来自 `sandbox-policy.buildDockerArgs`（单一事实源）：

```
--pull=never --network none --read-only --cap-drop ALL
--security-opt no-new-privileges --pids-limit 128 --memory 512m --cpus 1
--user 1000:1000 --tmpfs /tmp:rw,noexec,nosuid,size=64m
--workdir /workspace
-v <appDir>:/app:ro -v <workspace>:/workspace:rw
```

只有两个挂载：源码只读、workspace 可写。

**绝不出现**：`--privileged`、host network、docker.sock、宿主机敏感目录。

证据：DW5（全部安全开关逐个断言）、DW6（禁止项逐个断言）、DW7（可变 tag 拒绝）、DW8（危险挂载拒绝）。

### 3.4 Workspace 隔离

- 路径：`<dataDir>/runs/<runId>/workspace`
- `runId` 白名单正则，拒绝路径穿越
- 容量上限（默认 64 MB）+ `assertQuota`
- Artifact 收集含 SHA-256，**拒绝符号链接**
- 容器不能写 Knowledge / Org / Runtime Store（只有 workspace 可写）

证据：DW18–DW22。

### 3.5 构建上下文最小化

白名单制（`DEFAULT_ALLOWLIST`），只复制运行 Worker 必需的文件。

**硬性排除**：`.git` / `.env` / `*.pem` / `*.key` / `data/` / `members/` /
`sessions/` / `logs/` / `runs/` / `*.db` / `node_modules` / `*.log` /
`.ssh` / `.aws` / `.config`。

额外保护：
- 拒绝输出目录位于源目录内（旧项目保持只读）
- `auditContextForSecrets` 作为最后防线（查文件名与内容中的凭据赋值）

证据：DW23–DW29。

### 3.6 镜像供应链

`image-manifest.mjs` 记录：
- 基础镜像 digest（必须固定，拒绝可变 tag）
- 构建上下文 Hash
- 依赖锁文件 Hash
- 构建时间
- 镜像身份
- `verified: false`（未构建验证前不得标记为可信）

`verifyWorkerImageManifest` 能检测：
- 构建上下文被偷换
- 依赖锁变化
- manifest 指纹不符

证据：DW30–DW34。

### 3.7 本机状态

```
Docker Engine         不可用（not_installed）
Worker 容器化          implemented_not_verified
Docker 集成测试         2 项 skip（DW35/DW36）
```

**未验证的能力**（如实）：

| 项 | 状态 |
|---|---|
| Worker 真正在容器内运行 | **未验证** |
| 容器内无法访问宿主机文件 | **未验证** |
| 容器内无法联网 | **未验证** |
| 容器内无法启动子容器 | **未验证** |
| Bridge 在真实容器内通信 | **未验证** |

代码与测试框架已就绪，需要 Docker 环境才能验证。

---

## 4. P4 Apply Restore

`src/backup/restore-applier.mjs`。

### 4.1 设计

**版本化数据目录 + 原子目录切换**，不逐个覆盖数据库文件。

九步流程：

1. 确认校验（必须 `--apply` 且 `confirmation === backupId`）
2. Preflight（未完成 Run / 运行中容器 → 拒绝）
3. Pre-Restore Backup（可由调用方在关闭服务前完成并传入）
4. Staging 校验（复用 POC-08）
5. 跨 Store 完整性审计
6. Restore Intent 落盘
7. 目录切换（当前数据 → active，staging → dataDir）
8. 恢复后验证（再跑一次完整性审计）
9. RestoreCompleted 落盘

### 4.2 安全保证

| 保证 | 实现 |
|---|---|
| 任何一步失败都不删除旧数据 | 每个失败点都在移动前检查 |
| 目录切换失败立即回滚 | 记录 `moved`，逐个 rename 回去 |
| 应用 staging 失败回滚 | 双向回滚 + `ROLLED_BACK` 错误码 |
| 恢复后验证失败给出旧数据位置 | 错误信息含 `previousDir` 与 Pre-Restore Backup ID |
| 拒绝系统目录 | `assertSafeDataDir` 挡盘根与 Windows 系统目录 |

### 4.3 本阶段未执行真实恢复

演示与测试全部在合成临时目录执行。真实数据目录未动。

证据：RA1–RA28，含 RA10「Pre-Restore Backup 失败时中止且旧数据不动」、
RA13「恢复后验证失败时报告旧数据位置」。

---

## 5. P5 跨 Store 完整性审计

`src/backup/integrity-auditor.mjs`，五个域：

| 域 | 检查 |
|---|---|
| Org | Membership→Principal/Committee、RoleAssignment→Membership、Committee 父链与自引用 |
| Runtime | Run→Principal/Membership/Artifact、Outbox→Run、Journal→Run、Artifact SHA-256 |
| Knowledge | Item→Blob、Classification 合法性 |
| Auth | Credential→Principal、Session→Credential、Root 无 active 凭据、Root 不在 Org |
| Governance | Proposal→Meeting、Vote→Proposal、Decision→Proposal、Mandate→Decision |

**硬约束：不自动修复事实、不删除历史记录**（`repaired` 恒为 `false`）。

有 error 时 `ok=false`，阻止「恢复后进入正式使用」。

证据：RA16–RA28。

---

## 6. P6 多 Passkey 与凭据冗余

### 6.1 多凭据

- `beginAdditionalCredential` / `completeAdditionalCredential`：注册第 2/3 把
- `excludeCredentials` 防止重复注册同一认证器
- 不改动 Root 状态（`enrolledAt` 不变）

### 6.2 凭据管理

- `renameCredential`：改设备标签（不动公钥/计数器）
- `revokeCredential`：撤销单把
- **撤销最后一个 active 凭据默认拒绝**（会导致无法登录）
- `force: true` 才能撤销最后一个（明确知情）
- 撤销凭据连带撤销其会话

### 6.3 冗余健康度

`getRootStatus()` 新增：

- `hasRedundancy`：≥2 把才为 true
- `redundancyWarning`：0 把 → 「无法登录」；1 把 → 「建议注册第二把」
- `credentials`：只返回 ID 前缀（12 字符）、标签、时间、状态，**不返回公钥**

### 6.4 无万能重置入口

测试 MP20 断言 `webauthn-service` 不存在
`resetRoot` / `forceReset` / `recreateRoot` / `clearCredentials` /
`deleteAllCredentials` / `bypassEnrollment` 任何一个。

证据：MP1–MP23。

---

## 7. P7 Operations Center

### 7.1 API（全部经 Query Facade）

| 端点 | 权限 | 数据来源 |
|---|---|---|
| `GET /api/v1/operations/runtime` | 需登录 + `runtime.run.read` | `queries.runtime.listRuns` / `listOutbox` |
| `GET /api/v1/operations/sandbox` | 需登录 | 真实 Docker 探测 |
| `GET /api/v1/operations/recovery` | 需登录 + Run 读授权 | `queries.recovery` |
| `GET /api/v1/operations/integrity` | 需登录 | `queries.integrityAudit` |

**关键**：P0 复审时发现我最初直接访问 `committee.__internal`，
被 AB1/DP19 测试抓出并修正为受控查询。

### 7.2 UI

`public/assets/scripts/views/operations.mjs`：
- Runtime Operations（Run 状态、Outbox 状态、计数）
- Sandbox Operations（Docker 状态、隔离结论、Worker 容器化状态）
- Recovery Operations（未完成 Run、过期 Lease、孤儿 Outbox、outcome_unknown）
- 完整性审计（结论、错误/警告数、findings）

硬约束：
- 只 `textContent`，无 `innerHTML`
- 不提供 Docker 原始命令接口
- 不展示宿主机路径、密钥、凭据
- 不提供修改安全配置的按钮
- **Apply Restore 不在 UI 提供**（必须走独立高风险流程）

---

## 8. P8 TLS 与本地服务边界

保持 POC-08 的约束，不强行引入自签名 HTTPS：

| 项 | 状态 |
|---|---|
| 只绑定 `127.0.0.1` | 保持 |
| 固定 Origin | 保持 |
| Host 校验 | 保持 |
| CSRF | 保持 |
| `SameSite=Strict` | 保持 |
| 标记 `development_local_only` | 文档记录 |
| 非 loopback Host 拒绝 | 保持 |
| `Secure` Cookie | **未启用**（localhost HTTP 下会导致 Cookie 不发送） |

HTTPS 扩展接口与安全边界见
`docs/architecture/containerized-worker-runtime.md` 第 6 节。

---

## 9. P9 数据保护策略

保持 POC-08 结论，不强行更换数据库：

| 项 | 状态 |
|---|---|
| SQLite 实现 | 保持（node:sqlite） |
| DPAPI CurrentUser KEK | 保持（持久化） |
| Blob AES-256-GCM | 保持 |
| 备份 AES-256-GCM | 保持 |
| Manifest HMAC | 保持 |
| 数据目录 ACL | 保持 |
| SQLite 元数据明文 | **如实记录** |
| SQLCipher | **不采用**（见 ADR-031） |

---

## 10. 测试读数

### 10.1 全量

| 命令 | Tests | Pass | Fail | Skip | Exit |
|---|---:|---:|---:|---:|---:|
| `npm test` | 979 | 962 | 0 | **17** | 0 |

**17 项 skip 全部是 `[DOCKER]`**：15 项 POC-08 + 2 项 POC-09，本机无 Docker Engine。

### 10.2 新增测试组

| 命令 | Tests | Pass | Skip |
|---|---:|---:|---:|
| `test:outbox` | 30 | 30 | 0 |
| `test:docker-worker` | 36 | 34 | 2 |
| `test:backup`（含 restore-apply） | 52 | 52 | 0 |
| `test:auth`（含 multi-passkey） | 56 | 56 | 0 |

### 10.3 测试分级

| 级别 | 数量 | 真实执行 |
|---|---:|---|
| Unit | ~800 | 是 |
| Integration（真实 SQLite / 加密 / 备份 / 目录切换） | ~140 | 是 |
| Platform（真实 Windows DPAPI） | 6 | 是 |
| **Docker** | 17 | **否**（本机无 Docker） |
| End-to-End 演示 | 9 组 | 是 |

### 10.4 演示

`poc01`–`poc09` 及 `poc04:my-agent` 全部 exit 0，「演示完成」且「临时目录已清理：true」。

### 10.5 测试驱动发现并修复的真实缺陷

1. **`buildDockerArgs` 不校验挂载**（fail-open）：被 DW8 抓出
2. **Operations API 访问 `__internal`**：被 AB1/DP19 抓出
3. **`appendEvents` 事务被重复包裹**：拆分时发现并抽出 `appendEventsInTransaction`
4. **`activationGate` 冲突检查 fail-open**（POC-08 遗留，本轮验证仍有效）
5. **Auth Store `backupTo` 调用不存在的方法**（POC-08 修复，本轮验证）
6. **`--rm` 在容器参数中重复**：构造参数时发现并去重

---

## 11. 剩余阻塞与风险

见 `docs/operations/poc-09-operations-runbook.md` 与各 security 文档。

---

## 12. 复现方式

```bash
cd C:\committee
npm test                       # 979 项（962 pass / 17 skip）
npm run test:outbox            # 30 项
npm run test:docker-worker     # 36 项（34 pass / 2 skip）
npm run test:backup            # 52 项
npm run test:auth              # 56 项

npm run poc09                  # 11 组演示
npm run ops:status             # 运维状态汇总
npm run recovery:scan          # Run Recovery 扫描（只读）
npm run security:posture       # 动态安全状态
npm run root:status            # ROOT NOT ENROLLED
npm run docker:verify          # DOCKER_INTEGRATION_NOT_RUN
```

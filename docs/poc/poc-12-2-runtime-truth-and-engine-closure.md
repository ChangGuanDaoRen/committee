# POC-12.2：Runtime 事实闭环与真实 Agent 引擎接入

> 日期：2026-12-24
> 基线 HEAD：`200aa553566f2d0495768a81ff8ea586b3096960`
> 分支：`feat/poc-12-2-runtime-truth-and-engine-closure`
> 最终 HEAD：`PENDING`
>
> 验收维度 A（Runtime Assurance Closure）：**`accepted_with_known_limitations`**
> 验收维度 B（Agent Engine Integration）：**`not_verified`（my-agent 许可证缺失，准入未通过）**

## A. Git

| 项 | 值 |
|---|---|
| 基线 | `200aa553566f2d0495768a81ff8ea586b3096960` |
| 分支 | `feat/poc-12-2-runtime-truth-and-engine-closure` |
| 最终 HEAD | `d07bb852a1bb1123b415c62e977dd3320e552776` |
| 提交列表 | `a36028e` → `130ec7a` → `8ffb370` → `563f2a8` → `e42c11f`（补齐 Native Helper/ Supervisor/故障注入）→ `b5dd5c9`（文档）→ `d07bb85`（Linux skip 修正） |
| 变更统计 | 43 files, +1668 / −211（200aa55..d07bb85） |
| 未提交文件 | 0（交付时） |

## B. 已修复缺陷与复现

| 缺陷 | 复现 | 修复 | 测试 |
|---|---|---|---|
| Worker 虚报取消即 confirmed | Worker `run.cancelled {confirmed:true}` | Parent 取消状态机 7 阶段；活跃请求/进程树均需确认 | CL1/CL2 |
| 终止未知时删 Sandbox 所有权 | Provider `terminationUnknown=true` | 两阶段 `stopSandbox`/`finalizeSandbox`，保留 PID/Proof/Workspace | CL2 |
| Artifact 在 PID 验证前收集 | 旧顺序 shutdown→collect→terminate | stop→collect(重算 SHA256)→finalize | WI1；demo |
| 同 requestId 重复调用 Provider | 10 并发同一 requestId | Broker inFlight/completed + dispatch_started 持久化 | BI1–BI5 |
| Ledger 静默损坏/保存失败 | 写坏 json / save throw | LedgerStoreError；Provider 不调用 | BI3/BI4 |
| Budget NaN/非整数 | 注入小数/NaN | validateBudget 严格校验 | UL1–UL6 |
| Bridge Waiter/abort 失效 | 已 abort signal | 立即 reject；race 后清理全部 waiter | BF1/BF2 |
| 协议违规只记录 | malformed/duplicate/unknown/runId mismatch | onProtocolViolation → outcome_unknown + kill | BF3 |
| WorkLinkAdded linkId 不一致 | linkRun/linkArtifact | 采用 Store 真实 linkId；重复不生成伪事件 | WC5 |
| Criteria 仅查记录存在 | artifact_hash_valid/source_hash_match/tool_invocation_evidence | artifactVerifier + toolInvocationLookup 真实校验 | WC1–WC5 |
| Provider 特殊 IP/端口 | 文档/TEST-NET/IPv6 转换/8443 | 扩展 BlockList + 默认 443 | PS1–PS8 |
| Launcher 布尔当真实验证 | appContainer=true/inJob=true | 拆分 workerTokenVerified/jobMembershipVerified，当前 false | runtime-status |

## C. 取消状态机

`cancellation_requested → worker_acknowledged → host_requests_draining →
host_requests_drained → process_tree_terminating → process_tree_terminated →
cancellation_confirmed`（或 `cancellation_unknown` → `outcome_unknown`）。

## D. 测试矩阵

本机 Windows 10（19044）：`npm run sandbox:windows:test` 12/12 PASS；
`npm run test:non-docker` **1311 tests / 1311 pass / 0 fail / 0 skip**；
Windows AppContainer 集成 6/6 PASS。

| 类别 | 测试数 | Pass | Fail | Skip |
|---|---:|---:|---:|---:|
| Non-Docker | 1311 | 1311 | 0 | 0 |
| Runtime Lifecycle / Cancel | 8 | 8 | 0 | 0 |
| Bridge Fail-Closed | 3 | 3 | 0 | 0 |
| Broker Idempotency / Ledger | 20 | 20 | 0 | 0 |
| Provider Security | 8 | 8 | 0 | 0 |
| WorkPackage Criteria / Link | 5 | 5 | 0 | 0 |
| AppContainer Integration | 4 | 4 | 0 | 0 |
| Runtime Supervisor | 1 | 1 | 0 | 0 |
| Evidence (HMAC) | 5 | 5 | 0 | 0 |

## E. GitHub Actions

**HEAD `d07bb85` 的 POC-12.2 非 Docker Workflow（全部 success）：**
https://github.com/ChangGuanDaoRen/committee/actions/runs/51692929323

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51692929323/job/159795533575 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51692929323/job/159795533321 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51692929323/job/159795533613 |

Windows 全步骤 success：Non-docker tests → DPAPI → MinGW → 12 项 native sandbox → sandbox status → AppContainer integration → runtime status → engine status → demos（含 `poc12:2`）→ `git diff --check`。Linux 明确 not_applicable。

Docker 专属 Workflow（`poc09-ci.yml`）既有真实失败原样保留：DNS 未隔离、宿主敏感路径可见、rootfs UNKNOWN、DW9/DW10 错误码不一致。

## F. Runtime Evidence 样例

每 Run 证据：`temp/sandbox-evidence/runtime-integration/<runId>.json`（HMAC 签名，
`schemaVersion=2`）。当前关键字段：
`launcherTokenReported=true`、`launcherJobReported=true`、
`workerTokenVerified=false`、`jobMembershipVerified=false`、
`verificationLevel='launcher-reported'`。新增 Parent Native Helper
`verify-worker-token.c` 按 Worker PID 独立查询 `TokenIsAppContainer` /
`TokenAppContainerSid` / `IsProcessInJob`，在 Helper 缺失、PID 不匹配、
非 AppContainer Token 时一律 fail-closed；当前 Launcher 未将预期 AppContainer SID
通过可信通道传给 Parent，故不把 launcher-profile SID 冒充 Worker Token SID，
独立验证结果保持 `not_verified`。

## G. Agent Engine Readiness / my-agent 准入

只读检查旧项目 my-agent（HEAD `1c4658681617ad0bd3f3bd1da3e1c25073848d77`）：
确认 `kernel/runtime/agent-loop.mjs` 存在真实 `runModelGeneration` 入口；
`C:\tools\my-agent` **无 LICENSE 文件、package.json 无 license 字段**。
按准入闸门，禁止复制源码，禁止推定许可证允许，禁止用 Fixture 冒充真实引擎。
`agent_engine_readiness = agent_engine_not_verified`。

## H. 风险与 POC-13 准入

Runtime Assurance Closure 的 P0 项已全部有实现与测试；但：

- Worker Token/SID 与精确 Job 归属的 Parent 独立查询未验证；
- Evidence HMAC key 为本机文件密钥，不是生产 DPAPI；
- 真实模型 API、真实 Vault 写入、Root/Governance、SQLite 加密、Docker 失败均保持原状；
- 真实 my-agent Engine 因许可证缺失未接入。

**POC-13 准入：不具备。** 前置条件：真实 Agent Engine 选择与许可证准入解决、
Worker Token/Job 独立验证、跨机器与对抗性测试完成。

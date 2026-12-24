# POC-12.1：受控 Agent 引擎接入、运行时生命周期可靠性与模型/授权安全闭环

> 日期：2026-12-24
> 分支：`feat/poc-12-1-agent-runtime-assurance`
> POC-12 起始 HEAD：`2f23462ae8e84741ad19702a3564234abba019e1`
> 最终验收：**`accepted_with_known_limitations`**
>
> Root `NOT ENROLLED`；Governance `NOT ACTIVATED`；`PRODUCTION IMPORT LOCKED`
> Real Vault Write `live_write_not_verified`；真实模型 API **未执行**（Fake / Loopback Fixture）
> 真实 my-agent Agent Loop **未接入**（`agent_engine_readiness = agent_engine_not_verified`）
> SQLite `sqlite_encryption_unavailable`；Docker 既有失败保留
> 跨用户/跨机器/对抗性渗透：**未验证**

## A. Git

| 项 | 值 |
|---|---|
| POC-12 起始 HEAD | `2f23462ae8e84741ad19702a3564234abba019e1` |
| POC-12.1 分支 | `feat/poc-12-1-agent-runtime-assurance` |
| 最终 HEAD | `064611ec6773e9a48bc52e9e1fb7e4926d035cce`（代码/测试/CI 完成提交；报告回填提交另计） |
| Commit 列表 | `2a46474` runtime 实现 → `dcd0e0e` 文档/ADR → `88e1cf3` CI 更新 → `14fbb80` Linux 测试 skip 修正 → `064611e` Bridge 退出竞态修复 |
| 变更文件统计 | 59 files, +2856 / −654（至 `88e1cf3`；`14fbb80` 仅测试 skip 1 文件） |
| 未提交文件 | 0（交付时） |
| 推送状态 | 独立分支推送；未合并 main / POC-12 |

## B. 架构

详见 `docs/architecture/poc-12-1-runtime-assurance.md`。核心变化：

1. `RunExecutionControl`：每 Run 独立 AbortController、Deadline、活跃 Model/Tool
   请求集、Bridge/Launcher 进程、终止与清理状态。
2. Sandbox Provider 是 Launcher 进程唯一所有者；Bridge 使用 `existingChild` 仅接管
   stdio，不再产生「Provider 没有 process」的分离。
3. 真实终止：请求停止 → 等 exit → 检查 Worker PID → 释放 Workspace；无法确认记录
   `process_termination_unknown`。
4. 可信启动证明：proof 文件在 Worker ACL 之外，绑定 nonce/runId/launcherPid/SID/
   Job 指纹；每 Run 独立 HMAC 证据 + Execution Build Manifest。
5. Usage Ledger：预算预留/结算/UNKNOWN 保守记账，可从持久化 snapshot 恢复。
6. WorkPackage 预绑定 + Acceptance Criteria 快照；Agent 无 review 动作不能自批。
7. Engine Bundle：`controlled-worker-engine 1.1.0` deterministic fixture；
   真实 my-agent 引擎明确标为未接入。

## C. 缺陷闭环

| # | 修改前缺陷 | 复现 | 修复 | 测试 |
|---|---|---|---|---|
| 1 | Sandbox Provider 的 `process` 可能为 null；Bridge 持有真实进程 | 旧 `buildLaunchSpec` + Bridge spawn | `startSandbox` 创建进程，Bridge `existingChild`；Provider 统一所有权 | WI1/WI3、CL1 |
| 2 | `child.killed` 被当作退出证明 | 取消/销毁路径 | `terminateSandbox` 等 exit + PID 检查；`terminationUnknown` | CL1；demo 40/41 |
| 3 | 超时后 Worker 可能继续运行 | 模型 hang + 短 deadline | 统一 `control.requestCancel` + Broker AbortSignal + terminate | `poc12:1` 37；CL1 |
| 4 | Worker 收到 cancel 立即确认 | 旧 `run.cancel` handler | 停止新请求，等待 activeRequests 排空；未排空 `confirmed=false` | CL1 |
| 5 | start-record 在 Workspace 内，Worker 可写 | 写 `start-record.json` | proof 移到 `runRoot`，nonce/runId/launcherPid 校验 | WI4 |
| 6 | Runtime evidence 全局单条普通 JSON | 旧记录可被覆盖/篡改 | 每 Run 文件 + HMAC + Build Manifest；旧 schema invalid | EV1–EV4 |
| 7 | 预算检查后记账，可并发穿透 | 10 并发请求 | UsageLedger reserve/settle；requestId 幂等 | UL1–UL6 |
| 8 | Deadline 从首次模型请求起算 | 慢启动 | 从 `Run.createdAt` 起算；禁止 Math.max 放宽 | UL5；RT18 |
| 9 | Token 字符/4，中文偏低 | 中文 Prompt | UTF-8 字节/3；estimated vs provider_reported | UL6 |
| 10 | Provider 只做字符串回环判断，无 DNS/私网校验 | 私有 DNS/rebinding | DNS 全量校验 + IP pinning + AbortSignal | PS1–PS6 |
| 11 | 模型 args 可覆盖 `committeeId` | `{...plan.args}` 后展开 | Parent 重建 trusted scope；禁止字段拒绝 | CW5 |
| 12 | WorkPackage 在 Run 结束后才 linkRun | demo 旧流程 | `startRun({workId})` 派发前 link；失败不派发 | WP-RUN1/2 |
| 13 | Acceptance Criteria 只打印，不持久化 | demo 旧 criteria | work_package 持久化 + prepare 冻结 + 证据评估 | WC1–WC4 |
| 14 | Artifact 在进程仍可写时收集 | 旧顺序 | 先停止进程，Parent 重算 Hash，再删 Workspace | CW1/CW4/WI1 |
| 15 | 简化 Worker 只有一次工具调用 | 旧 worker | 多轮循环 + maxModelRequests/maxToolInvocations | demo 22/23；CW5 |

## D. 测试矩阵

本机 Windows 10（19044）实测；`npm run sandbox:windows:test` 先刷新证据，
再跑 `npm run test:non-docker`。1294 项全部通过，0 fail / 0 skip。

| 类别 | 测试文件数 | 测试数 | Pass | Fail | Skip |
|---|---:|---:|---:|---:|---:|
| Non-Docker | 81 | 1294 | 1294 | 0 | 0 |
| Runtime Lifecycle（EC/CL） | 2 | 4 | 4 | 0 | 0 |
| Bridge（Controlled Worker Adapter） | 1 | 5 | 5 | 0 | 0 |
| Sandbox Integration（Windows-only） | 1 | 4 | 4 | 0 | 0 |
| Model Broker（Broker + Usage Ledger） | 2 | 14 | 14 | 0 | 0 |
| Provider Security | 1 | 6 | 6 | 0 | 0 |
| Tool Gateway（既有 + CW5） | 3 + CW5 | 51 + 1 | 52 | 0 | 0 |
| Agent Engine（Engine Bundle + adapter） | 2 | 8 | 8 | 0 | 0 |
| WorkPackage Saga（workpackage loop + cross store） | 2 | 23 | 23 | 0 | 0 |
| Acceptance Criteria | 1 | 4 | 4 | 0 | 0 |
| Artifact（CW1/CW4/WI1） | 2 | 5 | 5 | 0 | 0 |
| Evidence（per-run HMAC） | 1 | 4 | 4 | 0 | 0 |
| Recovery（Cross-Store） | 1 | 21 | 21 | 0 | 0 |
| Security（log-redaction + provider） | 2 | 10 | 10 | 0 | 0 |

注：类别之间有交叉；总数以 Non-Docker 为准。Linux CI 的 Windows-only 测试会显式 skip，
不把 skip 当作 PASS。

## E. GitHub Actions

**HEAD `064611e` 的 POC-12.1 非 Docker Workflow：**
https://github.com/ChangGuanDaoRen/committee/actions/runs/51582491964

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51582491964/job/159427747130 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51582491964/job/159427746850 |
| Docker scope notice | success（仅范围声明，不是 Docker 验证） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51582491964/job/159427747455 |

Windows 关键步骤全部 success：`npm ci` → Non-docker tests（1294 项，6 项 Windows-only 在无证据首轮显式 skip）→ DPAPI → MinGW → **12 项 native sandbox tests** → sandbox status → **Runtime sandbox integration tests（6/6）** → runtime status → engine status（`my-agent NOT_INTEGRATED`）→ demos（poc10/11/11:1/11:2/poc12/poc12:1）→ `git diff --check`。

Linux：non-docker 成功；`sandbox:windows:status` / `runtime:status` 明确 `not_applicable`；`poc12:1` 对 Windows-only 内容明确 not_applicable；engine status 明确 my-agent 未接入。

Docker 专属 Workflow（`poc09-ci.yml`）的既有真实失败未修改、未合并：DNS 未隔离、宿主敏感路径可见、rootfs UNKNOWN、DW9/DW10 错误码期望不一致。

## F. 风险

### P0

| 风险 | 影响 | 状态 |
|---|---|---|
| 真实 my-agent Agent Loop 未接入 | 不能声称真实引擎已集成 | `agent_engine_not_verified` |
| 真实模型 API 未调用 | Provider 仅 Fixture/单元测试 | 未执行 |
| 生产 Runtime 仍锁定 | 真实受控执行不可用 | production_locked |
| Docker 安全失败 | Docker Worker 不可用 | 原样保留 |

### P1

| 风险 | 影响 | 状态 |
|---|---|---|
| 跨用户/跨机器未验证 | 其他环境可能不成立 | UNKNOWN |
| 无对抗性渗透测试 | 未知绕过 | UNKNOWN |
| SQLite 明文 | 同用户可读 | 已知 |
| Root/治理未激活 | 无真实授权 | 用户决定 |
| 真实 Vault 写入未验证 | 不能声称写入可用 | `live_write_not_verified` |
| Evidence HMAC key 非 DPAPI 生产密钥 | 生产签名能力未验证 | `test_only` 限制 |
| SID 为 launcher-profile 来源 | Token SID 二次比对未验证 | 已记录 |

### P2

| 风险 | 影响 | 状态 |
|---|---|---|
| 只有单机 Scheduler | 未验证多 Agent | 设计边界 |
| Engine 仍是 fixture | 复杂任务能力有限 | 已知 |
| 部分 Artifact/Criteria 验证为确定性简化 | 不是完整取证系统 | 已知 |

## G. 最终验收

**`accepted_with_known_limitations`**

1. Worker 超时后是否能确认停止：**是**（terminate 等 exit + PID 检查；`terminationUnknown` 如实记录）。
2. 用户取消是否能真实终止模型请求、工具请求和进程树：**是（有边界）**；Fake/本地测试通过，真实外部 Provider 未验证。
3. Model Budget 是否在并发和故障下可信：**是**（Ledger 预留/幂等/UNKNOWN 保守；持久化 snapshot）。
4. Provider 是否防止 SSRF：**是**（allowlist + DNS 全量私网拒绝 + IP pinning）；真实网络未验证。
5. Worker 是否不能修改可信 Run Scope：**是**（Parent 重建；禁字段拒绝）。
6. WorkPackage 是否在派发前绑定 Run：**是**（`startRun({workId})` 预绑定；失败 blocked）。
7. Acceptance Criteria 是否被持久化和验证：**是**（定义快照、评估、人工复核）。
8. Runtime Evidence 是否不能被 Worker 伪造：**是**（Workspace 外 proof + nonce + HMAC；WI4）。
9. 是否真正接入 my-agent Agent Loop：**否**。使用的是 `controlled-worker-engine` deterministic fixture；my-agent 旧项目只读且缺少 License/依赖边界，`agent_engine_readiness=agent_engine_not_verified`。
10. 是否具备进入 POC-13 的条件：**是，但有已知限制**（真实引擎/真实模型/跨机器/对抗性测试未完成）。

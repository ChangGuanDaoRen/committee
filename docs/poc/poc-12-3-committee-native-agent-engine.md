> **POC-12.4 审计补充**：POC-12.3 报告中“Checkpoint 可恢复”仅指存储/计划能力；真实 Conversation Snapshot、跨进程恢复与 `resumeFrom` 已在 POC-12.4 补齐。POC-12.3 的 `AgentToolCallAuthorized` 事件已废弃，授权事实改由 Parent Tool Journal 记录。

# POC-12.3：Committee Native Agent Engine 与执行内核收口

> 状态：实施完成，待用户验收（Runtime Assurance / Native Engine 分开判定）
> 基线：`e8ee3773b1b6ce7674eebf4c813f0deb4a53e71b`（POC-12.2）
> 分支：`feat/poc-12-3-committee-native-agent-engine`
> 主要报告：本文件

## 一、结论摘要

POC-12.3 完成三件事：

1. **旧 Agent Runtime 退役**：删除 my-agent Adapter、专属测试与 Demo；`openCommittee()` 不再接受外部 Runtime 配置；Engine Bundle 只含 Committee 自有源码。
2. **Runtime Supervisor 持久化**：`requestRun` / `dispatchRun` / `watchRun` / `waitForRun` / `cancelRun` / `inspectRun` / `reconcileRun` 形成真实异步生命周期；Adapter `startRun()` 在 Worker Accepted 后立即返回；Event Pump 按持久化 Cursor 消费事件。
3. **Committee Native Agent Engine**：`src/agent-engine/` 实现多轮 Agent Loop、Context Builder、Context Budget、Model Client、Action Schema、Tool Registry、Session Store、Event Journal、Checkpoint，并通过 Controlled Worker / Process Sandbox 端到端执行。

Final 判定：
- **A. Runtime Assurance Closure：`accepted_with_known_limitations`**
- **B. Committee Native Agent Engine：`implemented_and_demonstrated`（单 Agent 闭环已跑通；真实模型 API 与真实 Vault 写入仍未执行）**
- **C. 旧系统退役：`retired`**
- **production_readiness：`not_ready`（按设计保持）**

## 二、旧系统退役（A）

| 项 | 结果 |
|---|---|
| `src/runtime/adapters/my-agent/` | 已删除 |
| `tests/runtime/my-agent-worker.test.mjs` | 已删除 |
| `tests/runtime/gateway-proxy.test.mjs`（my-agent 专属） | 已删除 |
| `scripts/poc-04-my-agent-demo.mjs` | 已删除 |
| `package.json` `poc04:my-agent` | 已移除 |
| `openCommittee({ myAgent })` | 已移除，传入不再生效 |
| `engine-status` | 改为 Committee Native Agent Engine |
| 旧中央目录 / 旧 Agent 目录 | 非运行时、非构建、非 CI 依赖；不得修改 |

`src/migration/my-agent-asset-mapper.mjs` 保留为**数据迁移**模块，不加载旧 Runtime；仅由 Migration Domain 的离线 dry-run 使用。

## 三、Runtime Supervisor（B）

实现文件：`src/runtime/execution/runtime-supervisor.mjs`、`src/runtime/runtime-service.mjs`、`src/runtime/run-store.mjs`（schema v3 `run_observation`）。

生命周期：
```
requestRun  → RunRequested + Outbox 原子落库，立即返回 requested
dispatchRun → prepare → DispatchStarted → Adapter startRun → Accepted，立即返回 accepted
watchRun    → 读取持久化 observation（runId 的 phase/dispatchState/eventCursor/worker/active requests/cancellation/termination）
waitForRun  → 有界等待真实终态（并等待 Adapter monitor 完成 Artifact 收集）
cancelRun   → Parent 取消状态机 + 两阶段终止
inspectRun  → Run + observation 合并视图
reconcileRun→ 真实对账：DispatchStarted/Accepted 不自动重派发
```

持久化 `run_observation` 字段：adapterId、externalRunId、phase、dispatchState、eventCursor、lastObservedAt、lastEventAt、worker、activeModelRequests、activeToolInvocations、cancellationState、terminationState、outcomeUnknown。

关键规则：
- Adapter `startRun()` 只到 Worker Accepted，不等待 Agent Loop 终态；
- Event Pump 从 `eventCursor` 继续，使用 Adapter sequence 作为幂等键，重复事件不重复落库；
- `RunCompleted` 落库后仍等待 Adapter monitor 完成 Artifact 收集与 SHA-256 重算；
- DispatchStarted 的 Run 在重启后只能转 `outcome_unknown`，绝不自动重新派发；
- `maxConcurrentRuns` admission 同步原子预留。

测试：`tests/runtime/runtime-supervisor.test.mjs`、`tests/runtime/runtime-supervisor-persistence.test.mjs`、`tests/runtime/cancel-lifecycle.test.mjs`。

## 四、Worker Token / Job 独立验证

- Native Helper：`src/runtime/sandbox/windows/native-launcher/verify-worker-token.c`
- Parent 封装：`src/runtime/sandbox/windows/verify-worker-token.mjs`

Parent 通过 `--profile committee.poc11.sandbox` 让 Helper 独立推导 AppContainer Profile SID（不经过 Worker Workspace），再按 Worker PID 查询：
- `TokenIsAppContainer`
- `TokenAppContainerSid`（动态缓冲区，避免 MinGW 结构体问题）
- `IsProcessInJob`
- 进程创建时间（与 Launcher start-record `createdAt` 比对，拒绝 PID 重用）

只有全部满足才写 `workerTokenVerified=true`、`jobMembershipVerified=true`。本机 Windows 10 实测：`verificationLevel=parent-independent-win32`。Linux 明确 `not_applicable`。

## 五、Committee Native Agent Engine（C）

源码结构：
```
src/agent-engine/
  engine/     agent-engine.mjs / agent-loop.mjs / turn-controller.mjs / execution-state-machine.mjs / engine-registry.mjs
  context/    context-builder.mjs / context-budget.mjs / conversation-assembler.mjs
  model/      model-client.mjs / model-response-normalizer.mjs / structured-output-parser.mjs
  tools/      agent-tool-registry.mjs / tool-call-validator.mjs / tool-result-normalizer.mjs
  sessions/   agent-session.mjs / agent-session-store.mjs / checkpoint-manager.mjs
  prompts/    system-policy.mjs / prompt-composer.mjs
  contracts/  engine-contracts.mjs / engine-errors.mjs
```

核心行为：
- Action Schema 只有 `final` / `tool_call` / `continue` / `yield` / `error`；未知字段、非法 JSON、超长内容、非法工具 ID 一律拒绝；
- 每次 Tool Call 先过 Agent Registry，再由 Parent Tool Gateway 重新授权；
- Model Client 只经 Host Model Broker；Provider 由 Broker 管理，Worker 不保存 API Key、不能修改 Endpoint；
- Context Builder 强制 Source Scope，来源正文只进入 `untrusted-source` 分区；
- Session Event Journal 记录 `AgentRunStarted`、`AgentContextBuilt`、`AgentTurnStarted`、`AgentModelRequestDispatched`、`AgentModelResponseReceived`、`AgentActionParsed`、`AgentToolCallRequested/Authorized/Rejected/ResultReceived`、`AgentCheckpointSaved`、`AgentRunCompleted/Failed/Cancelled/OutcomeUnknown` 等；
- Checkpoint 保存 Conversation Hash、已完成 Tool IDs、已结算 Model Request IDs、未结算请求、Budget、Deadline、Engine Build Hash。

## 六、Independent Review

- `work_review` 表：`reviewId`、`workId`、`reviewerPrincipalId`、`committeeId`、`membershipId`、`criteriaSnapshotHash`、`evidenceSnapshotHash`、`decision`、`comment`、`authorizationDecisionRef`、`createdAt`。
- `complete()` 不再接受 `reviewConfirmed` 布尔值，必须提供真实 `reviewId`。
- Reviewer 必须是不同于执行 Agent 的 Principal，有 Active Membership，并通过 `knowledge.work.review` 授权。
- Evidence/Criteria 变化后旧 Review 失效。
- Review 记录 append-only。

## 七、Demo

`scripts/poc-12-3-demo.mjs`（`npm run poc12:3`）：
- 合成组织、合成 Vault、Fake Model Provider、Process Sandbox（test_only）；
- WorkPackage → Context Manifest → Mandate → Supervisor Run → Native Engine 多轮（4 次模型请求、3 次工具，3 种工具）→ Artifact → Criteria → Independent Review → Completed；
- Session/Event Journal/Checkpoint 真实落库；
- `临时目录已清理：true`。

## 八、测试

| 套件 | 结果 |
|---|---|
| Non-Docker 全量（本机 Windows） | **1337 tests / 1337 pass / 0 fail / 0 skip** |
| Windows native sandbox | 12/12 PASS |
| Windows AppContainer Integration | 4/4 PASS（含 Parent 独立 Token/Job 验证） |
| WorkPackage → Run → Review | 2/2 PASS |
| Native Agent Engine 单测 | agent-loop / action-schema / context-builder / tool-registry / session-store / checkpoint / engine-registry / prompt-injection / integration 全部 PASS |

## 九、已知限制

- 真实模型商业 API 未调用；Fake Provider 通过不等于真实模型可用。
- 真实 Vault 写入未验证；仍为 `live_write_not_verified`。
- Root Enrollment、正式治理激活、Production Import 仍锁定。
- Worker 进程内 Agent Loop 使用 `vm.SourceTextModule` 加载白名单 Engine 源码；Node 版本提升需复核该路径。
- Process Sandbox 不是 OS 隔离，只用于 test_only。
- SQLite 未加密。
- Docker 历史失败保持原样（DNS 未隔离、宿主敏感路径可见、rootfs UNKNOWN、DW9/DW10）。
- Worker Token 独立验证只在本机 Windows 10 + MinGW 验证；跨机器/跨用户未测。

## 十、POC-13 准入

**部分具备**：单 Agent 闭环、Session、Checkpoint、Tool Gateway、Independent Review 已具备；仍缺真实模型 API 授权验证、生产 Root/治理激活与跨机器测试。因此 POC-13 可开始**设计与测试环境多 Agent 协调**，不得以生产就绪名义启动。

## 十一、Git

- 分支：`feat/poc-12-3-committee-native-agent-engine`
- 代码完成 HEAD：`a244be80f655b5f6e71adee8b6dc014286e090ed`
- 提交：`337ad07` Agent Engine → `8fd3cde` Runtime → `2732aee` Work Review → `058b374` 旧 Runtime 退役 → `8e0e322` 文档 → `a244be8` Supervisor 持久化测试

## 十二、CI（代码完成提交 `4ee42a1058172af443a41bebbbe3b8dcd29664ad`）

POC-12.2 非 Docker Workflow：https://github.com/ChangGuanDaoRen/committee/actions/runs/51719361685

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51719361685/job/159882026850 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51719361685/job/159882026827 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51719361685/job/159882026432 |

Windows 实际执行：Non-docker tests → DPAPI → MinGW → 12 项 native sandbox → AppContainer Integration（含 Parent Token/Job 独立验证）→ runtime/engine status → 全部 demos（含 `poc12:3`）→ `git diff --check`。

POC-09 的 Docker CI 既有失败保留（DW9/DW10 错误码与 Docker 隔离判据），未修改断言、未跳过。

## 十三、最终代码 HEAD

`4ee42a1058172af443a41bebbbe3b8dcd29664ad`（`fix(demo): use independent review records in POC-11 demos`）

后续仅文档收尾提交，不改变代码。

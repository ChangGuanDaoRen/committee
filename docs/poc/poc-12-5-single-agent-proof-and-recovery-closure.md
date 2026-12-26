> **POC-12.6 审计补充**：POC-12.5 遗留的 Session 公开 API 无授权、恢复接口接受调用者 runtimeFacts/expected、Deadline/Budget 可被新参数覆盖、Action Snapshot 绑定不完整与 Evidence Snapshot/Event 非事务问题已在 POC-12.6 修复；本报告描述 POC-12.5 时点状态。

# POC-12.5：单 Agent 持久恢复、上下文权威性与成果证据最终闭环

> 基线：`fe4df6514f8c4609afd09179e68ffbc9c9ea99ba`（POC-12.4）
> 分支：`feat/poc-12-5-single-agent-proof-and-recovery-closure`
> 状态：实施完成，待用户验收；`accepted_with_known_limitations`

## 一、结论

POC-12.5 针对独立审查发现的缺口完成最后一轮单 Agent 收口，五项 P0 全部落地并由测试证明：

1. **Parent Context Resolver 严格身份绑定与 fail-closed**；
2. **Run Request 幂等冲突在数据库事务内比较 Fingerprint**；
3. **Outbox Dispatch 严格不变量与条件状态转移**；
4. **Checkpoint v3：Model Response / Action 持久化、Tool Journal 对账、真正跨进程 Agent Loop 恢复**；
5. **异步 WorkPackage Evidence Finalization 与来源实时重验证**。

Engine Bundle 增加 lstat/符号链接/路径穿越/清单外文件拒绝与 Worker 启动时安装 Hash 复核。
Readiness 由真实执行/证据事实计算，`production_readiness` 保持 `not_ready`。

## 二、Parent Context Authority

实现：`src/runtime/context/agent-context-resolver.mjs`（schemaVersion 2）

- ActorContext 必须由本实例校验，`actorContext.principalId === run.principalId`；
- Run Membership 必须与当前 Active Membership 一致（含 Membership ID）；
- Mandate 校验：存在、Active、未撤销、属于当前主体与 Committee、未过期、覆盖所需
  Action/Resource/Source Scope（缺失 Mandate 不视为允许）；
- Manifest：WorkPackage 绑定、Payload Hash 重新计算、来源必须在 Allowed Source Scope；
- 来源：Knowledge Gate 重新授权 → Knowledge Source Service 重新读取 → 对实际正文重算
  SHA-256 与 Manifest 比较；Adapter 自报 Hash 不一致按 UNVERIFIED 处理；
- Tool Scope：Registry + AuthorizeTool 必需；缺失拒绝；Engine Build Hash / Budget /
  Deadline 缺失或非法拒绝；
- Launch Context 深层冻结；`contextSnapshotHash` 覆盖身份/Membership/Committee/Mandate/
  Source Scope/Tool Scope/Manifest/来源 Hash/Engine Build/Budget/Deadline/任务引用；
- `metadata.agentContext` 不再进入指纹、Outbox 或持久化；metadata 仅保留白名单 labels。

测试：`tests/runtime/agent-context-resolver.test.mjs` CR1–CR20、`agent-context-authority.test.mjs` CA1。

## 三、Run Request 幂等与 Admission

- `run_projection.request_id` 唯一；`run_outbox(run_id)` 唯一；Schema v4。
- `appendEventsWithOutbox` 在 `BEGIN IMMEDIATE` 事务内比较重复 Request ID 的 Fingerprint：
  相同 Replay、不同 `RUN_REQUEST_ID_CONFLICT`（Runtime 映射 `RUNTIME_RUN_IDEMPOTENCY_CONFLICT`）。
- Admission 上限检查与 RunRequested/Outbox 同事务；Outbox 写入失败整体回滚（无僵尸 Run）。
- 跨进程并发测试（两个独立子进程 + 独立 SQLite Connection）：同 Fingerprint 只产生一个 Run；
  异 Fingerprint 一个成功一个冲突；3 个请求竞争 `maxConcurrentRuns=1` 只有一个名额；重启后
  Replay/冲突语义保持。

测试：`tests/runtime/run-request-idempotency-race.test.mjs` RID1–RID5。

## 四、Outbox Dispatch 不变量

`dispatchRun` fail-closed：Outbox 缺失 / 重复 / Run/Adapter/Fingerprint 不一致 / 已被 Claim /
已 DispatchStarted 均拒绝且不启动 Adapter。状态机 `pending|retryable → claimed → dispatching
→ delivered | outcome_unknown` 使用条件 UPDATE（`transitionOutbox`）作为线性化点；Lease 过期
不自动重派发；重启后不重复启动 Worker。

测试：`tests/runtime/outbox-dispatch-invariants.test.mjs` OB1–OB9。

## 五、Checkpoint v3 与真正恢复

Session Store Schema v3：
- `agent_action_snapshot`（Append-only）：Action Envelope、Action Hash、Response Hash、绑定；
- `agent_model_turn`：Model Turn 持久化状态机（单调推进）；
- Checkpoint：完整 Conversation Snapshot（512KB 上限，超限拒绝不截断）、`snapshotHash` 必须
  等于 Snapshot JSON Hash、Pending Action 与 Action Snapshot 引用、Tool Call → Invocation 映射。

Agent Loop：
- 模型返回后先持久化 Action Snapshot + `action_persisted` Checkpoint，再应用 Action；
- Tool 结果写回后立即保存 `after_tool_result` Checkpoint；
- 恢复时从 pendingAction 继续，不重发已结算模型；Tool 先经 Journal 对账（succeeded 复用、
  started/unknown Quarantine、not_found 用稳定 invocationId 派发）；
- Checkpoint 持久化失败 / onEvent 返回 Promise / Tool UNKNOWN / 模型超时 → `outcome_unknown`；
- Controlled Worker 通过 `bridge.checkpoint` 请求-应答等待 Parent 持久化确认。

Checkpoint Manager：
- Engine Build Hash 必须注入；Deadline 必须存在且不可延长；身份/Manifest 绑定校验；
- Snapshot/Action Hash 校验；Model Turn 状态校验；Runtime/Usage Ledger/Tool Journal/Context
  实时事实校验；`outcome_unknown`/终态不自动恢复。

跨进程恢复（独立子进程 + 真实 SQLite Store/Journal）：
- PR1：`action_persisted` 崩溃 → 恢复结果与无故障参考执行一致，模型不重发已结算请求；
- PR2：Journal 已成功但 Checkpoint 未写 → 对账复用结果，Tool 只执行一次；
- PR3：Journal started → Quarantine；
- PR4：模型已派发未结算 → Quarantine，不重发模型；
- PR5：`before_tool_call` 崩溃 → 稳定 invocationId 只执行一次 Tool；
- PR6：Snapshot 篡改 / Engine Build 不一致 → Quarantine。

测试：`checkpoint-recovery.test.mjs` CP1–CP12、`durable-model-action.test.mjs` DM1–DM6、
`checkpoint-process-recovery.test.mjs` PR1–PR6。

## 六、异步 WorkPackage Evidence Finalization

- `finalizeEvidence()`：重新授权来源 → 经 Knowledge Source Service / Obsidian CLI 重新读取 →
  正文重算 SHA-256 对比 Manifest；同时验证 Artifact 实际 Hash/大小、Run 身份/Engine Build、
  Tool Journal、Criteria；持久化 append-only `work_evidence_snapshot`（schema v2）。
- Evidence Hash 覆盖稳定事实；Review/Complete 前重新 finalize，任何来源/Artifact/Tool/Run/
  Criteria 变化使旧 Review Stale 或直接拒绝。
- `submitForReview` / `submitReview` / `complete` 在启用实时来源验证的实例上必须携带新鲜证据；
  Review Record + Event + Criteria + Snapshot Ref 同事务；Complete 同事务提交。
- Reviewer Membership 撤销后旧 Review 不能用于完成；`reviewConfirmed` 继续拒绝。
- 旧 `WorkSourceVerified` 历史事件不再作为当前证明。

测试：`tests/knowledge/work-evidence-finalization.test.mjs` EV1–EV6、`work-review.test.mjs` RV1–RV6、`work-package.test.mjs` WP11。

## 七、Engine Bundle 完整性

- `installAgentEngine` 只复制 `ENGINE_FILES`；lstat 拒绝符号链接/非普通文件；拒绝路径穿越与
  越界目标；拒绝清单外文件；安装后重算 `agentFilesHash` 并可对比 Parent 期望；
- 写入 `installed-engine-manifest.json`；Worker 启动前逐文件重算 Hash 并核对 Parent
  Launch Context 的 `engineAgentFilesHash`，不一致拒绝启动。

## 八、Readiness 校正

`runtimeExecution.engineReadiness()` 新增/校正：
- `agent_loop_readiness`：需 Session + Agent Event 事实 → `execution_evidence_present`；
- `session_persistence_readiness`：完整性校验通过 → `store_integrity_verified`；
- `checkpoint_recovery_readiness`：有 Checkpoint 只表示 `evidence_available`；
- `action_persistence_readiness`：有 Action Snapshot → `action_snapshot_evidence_present`；
- `context_provenance_readiness` / `work_evidence_readiness`：有 Evidence Finalization 事件
  → `source_verification_evidence_present` / `finalization_evidence_present`；
- `production_readiness` 恒为 `not_ready`。

## 九、已知限制（不得当作生产就绪）

- 真实模型商业 API 未调用；真实 Vault 写入 `live_write_not_verified`；Root/治理激活/
  Production Import 锁定；SQLite 未加密；`production_readiness = not_ready`；
- Controlled Worker Adapter 仍声明 `resume: false`；跨进程恢复证明在 Native Agent Engine
  层完成（Store → CheckpointManager → Engine resumeFrom → Tool Journal），Runtime
  `resumeRun` 在 Adapter 不支持时仍拒绝恢复；
- 模型请求在 `before_model_request` Checkpoint 之后、真正派发之前崩溃按保守策略 Quarantine；
- WorkPackage 来源变化后需要重新准备上下文（当前 WorkPackage 状态机仍限制已 running 工单
  修改 Manifest，需回退/新建工单）；
- Windows Token/Job 仅本机 Windows 10 + MinGW 验证；Docker 历史失败保留。

## 十、POC-13 准入

**测试环境单 Agent 可靠执行闭环：具备。**
**正式多 Agent 并行执行：不具备。** 仍需真实模型/真实 Vault/生产权限/跨机器验证与生产级
敏感数据保护。

## 十一、测试读数（本机 + CI）

| 套件 | 结果 |
|---|---|
| Non-Docker 本机（Windows） | 1406 tests / 1406 pass / 0 fail / 0 skip |
| Windows sandbox | 12/12 PASS（readiness=verified） |
| Windows AppContainer Integration | 4/4 PASS |
| WorkPackage → Run → Review | 2/2 PASS |
| Context Resolver CR1–CR20 | 20/20 PASS |
| Context Authority CA1 | 1/1 PASS |
| Request/Admission 跨进程 RID1–RID5 | 5/5 PASS |
| Outbox Dispatch 不变量 OB1–OB9 | 9/9 PASS |
| Durable Action DM1–DM6 | 6/6 PASS |
| Checkpoint CP1–CP12 | 12/12 PASS |
| 跨进程恢复 PR1–PR6 | 6/6 PASS |
| Evidence Finalization EV1–EV6 | 6/6 PASS |
| `npm run audit:legacy` | ok=true, findings=[] |
| 全部 Demo（poc10–poc12:5） | 10/10 exit 0 |

## 十二、Git 与 CI

- 分支：`feat/poc-12-5-single-agent-proof-and-recovery-closure`
- 基线：`fe4df6514f8c4609afd09179e68ffbc9c9ea99ba`
- 提交：
  - `8a85b3d` feat(agent-engine): checkpoint v3 durable actions and resume replay
  - `096e496` feat(runtime): context identity binding, request conflict and dispatch invariants
  - `f139745` test(poc-12.5): cover context authority, request races, dispatch invariants, durable actions, process recovery and evidence freshness
  - `378925a` docs(poc-12.5): report, architecture, security, runbook, ADR-131..137, demo and CI
  - `4df65cd` fix(demo): refresh workpackage evidence after source change in POC-11/12 demos
- 代码完成 HEAD：`4df65cd`（后续仅文档回填提交，不改变代码）

POC-12.2 非 Docker Workflow（`4df65cd`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51785424532

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51785424532/job/160094332652 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51785424532/job/160094332934 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51785424532/job/160094332972 |

POC-09 CI（Docker）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51785424409
- Windows platform (DPAPI)：success
- Linux unit + integration / Linux Docker (real containers)：failure（既有真实失败保留：DNS 未隔离、`/proc/1/root/etc/shadow` 可见等；未修绿、未跳过、未放宽断言）
- P2 的 DW9/DW10 错误映射未在本阶段修改，原测试保留原样。

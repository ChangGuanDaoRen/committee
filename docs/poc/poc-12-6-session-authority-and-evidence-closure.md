# POC-12.6：Session 权限边界、可信恢复与 Evidence 一致性收口

> 基线：`55fd00c6d02848c60a1523552aa93b2d2d2dca97`（POC-12.5）
> 分支：`feat/poc-12-6-session-authority-and-evidence-closure`
> 状态：实施完成，待用户验收（`accepted_with_known_limitations`）

## 一、结论

POC-12.6 完成单 Agent 的最后三项收口：

1. **Session / Event / Checkpoint 公开 API 统一授权**，敏感内容与底层 Store 隔离；
2. **恢复完全 Parent-Owned**，调用者不能提供 Runtime Facts / Identity / Deadline / Budget；
3. **Action Snapshot、Model Turn、Evidence Finalization 与 Readiness 证明来源**全部绑定真实事实。

Controlled Worker Adapter 继续保持 `resume: false`；Runtime 层 Resume 未打通，Native Agent Engine
层的 Checkpoint → Tool Journal → resumeFrom 恢复仍由独立子进程测试证明。

## 二、Session Authority

- 公开 `agentSessions` 全部要求 ActorContext；伪造/过期/跨实例上下文拒绝。
- `get`/`events`/`latestCheckpoint` 校验 Session 归属 Principal、Committee Active Membership 与
  Organization Policy；不存在与无权统一 `RUNTIME_SESSION_FORBIDDEN`，避免探测。
- `list`/`integrity` 必须显式 `committeeId`，只返回本人可见范围；`events` 需 Event 读取授权。
- Checkpoint 默认只返回元数据（ID/Session/Run/Turn/State/Phase/Hash/Engine Build/Resume Eligibility）；
  `conversationSnapshot`、`pendingAction`、`toolResults` 需 `includeContent` 额外授权。
- 公开 `restore()` 已移除；拆分为 `inspectRecoveryEligibility` / `requestResume` / `executeResume` /
  `reconcileResume`。`executeResume` 在 Adapter `resume:false` 时拒绝，且公开 Facade 不直接执行
  Runtime Resume。
- 内部 Runtime / Controlled Worker / Supervisor 继续使用私有 Session Store / CheckpointManager。

测试：`tests/runtime/session-authority.test.mjs` SA1–SA9。

## 三、Parent-Owned Restore Facts

`inspectRecoveryEligibility` 只接受 `{ sessionId, runId?, reason? }`。Runtime Facts 全部由 Parent 读取：

- Run 投影/状态/Dispatch/Outbox/Worker/Cancellation/Termination；
- Model Broker / Usage Ledger（dispatch started / settled / failed / UNKNOWN / budget）；
- Tool Journal（Invocation/Started/Succeeded/Failed/UNKNOWN/Result）；
- Session Store（Session/Event/Checkpoint/Action Snapshot/Model Turn）；
- Organization Store（Principal/Membership/Committee/Mandate/Policy Revision）。

调用者伪造 `runtimeFacts` / `expected` / `runStatus` / `engineBuild` / `deadlineAt` / `ledger` / `journal`
一律忽略。Run 缺失、Run/Session 不一致、Ledger/Journal/Context 不可用、身份/Mandate/Source 变化
均 Quarantine，并记录具体原因。

测试：`tests/runtime/restore-authority.test.mjs` RA1–RA5；`session-authority.test.mjs` SA8。

## 四、Deadline / Budget Continuity

Agent Loop 恢复时强制：

`effectiveDeadline = min(originalRunDeadline, checkpointDeadline, currentAuthorizedDeadline)`

Budget 从 Checkpoint 预算快照、已完成/未结算 Model Request、已完成/Pending Tool Invocation、
Runtime Ledger/Journal 综合计算；UNKNOWN 不释放预算，Pending 计入已用额度，重启不得扩大或清零。
Agent Loop 自身验证 `resumeFrom.deadlineAt`、Budget、Run/Session/Engine Build；不只依赖 Facade。

测试：`tests/agent-engine/recovery-budget.test.mjs` RB1–RB5；`checkpoint-recovery.test.mjs` CP1–CP12。

## 五、Action Snapshot / Model Turn

- Action Snapshot 不可变绑定全部字段：Snapshot ID、Request、Session、Run、Turn、Action Type、
  Action Hash、Response Hash、Engine Build；冲突返回 `ACTION_SNAPSHOT_CONFLICT`。
- Model Turn 绑定 Request/Session/Run/Turn/Engine Build，状态单调推进且终态不可覆盖；
  非法回退/跳过 `MODEL_TURN_INVALID_TRANSITION`，终态改写 `MODEL_TURN_TERMINAL`。
- Checkpoint 引用 Action Snapshot 必须存在且 Request/Session/Run/Turn/Build/Response/Action Hash 一致；
  每个应存在的 Model Request 必须有匹配 Model Turn，缺失 Quarantine。

测试：`tests/agent-engine/action-snapshot-binding.test.mjs` ASB1–ASB3、`durable-model-action.test.mjs`
DM1–DM6、`checkpoint-process-recovery.test.mjs` PR1–PR6。

## 六、Evidence Finalization / Review / Complete

- `insertEvidenceSnapshotWithEvent()`：Snapshot + Snapshot Hash + Finalization Event + WorkPackage ID +
  Evidence Hash + Actor + Created At 在同一 Work Store 事务提交，失败整体回滚。
- Snapshot 读取重算 Snapshot Hash 并校验 WorkPackage/Schema/Event 引用。
- `finalizeEvidence()` 重新授权来源、经 Knowledge Source Service/Obsidian 官方 CLI 重新读取正文并重算
  SHA-256；同时验证 Artifact 实际 Hash/Size、Run 身份/终态/Engine Build、Tool Journal 完整读取
  （`listAllInvocations`，无 1000 条静默截断）、Model Request 事实。
- Review 前统一检查全部必需证据；Complete 前再次执行 Finalization；任何来源/Artifact/Run/Tool/
  Criteria 变化使旧 Review Stale。Model/Tool 证据不可用时 fail-closed。
- Manual Review 状态不进入技术 Evidence Hash；技术证据不变则 Hash 稳定，技术证据变化仍 Stale。
- Reviewer Membership 撤销后旧 Review 不能用于完成；`reviewConfirmed` 继续拒绝。

测试：`tests/knowledge/work-evidence-finalization.test.mjs` EV1–EV9、`work-review.test.mjs` RV1–RV6。

## 七、Readiness

- 移除公开 `agentEngines.readiness(options)` 的 `checkpointRecoveryVerified` 参数。
- `checkpoint_recovery_readiness` 仅有 Checkpoint 时显示 `evidence_available`；Recovery Verified 必须由
  可核验的系统证据/测试证明，不能由调用者布尔值输入。
- 新增/区分：Engine Registered、Agent Loop Execution、Session Persistence、Action Persistence、
  Checkpoint Evidence、Context Provenance、Work Evidence、Runtime Integration、Production Readiness。
- `production_readiness` 恒为 `not_ready`。

## 八、已知限制（不得当作生产就绪）

- Controlled Worker Adapter `resume:false` 保持不变；Runtime Supervisor Resume 未实现。
- 真实模型 API、真实 Vault 写入、Root/治理激活、Production Import、SQLite 加密、跨机器/跨用户
  Token/Job 验证未完成。
- 本阶段恢复证明为独立子进程 Native Engine 测试，不等于真实 Worker/Sandbox 可恢复。
- `production_readiness = not_ready`。

## 九、测试与 CI

| 套件 | 结果 |
|---|---|
| Non-Docker 本机（Windows） | 1431 tests / 1425 pass / 0 fail / 6 skip（Windows-only 明确 skip） |
| Windows sandbox | 12/12 PASS（readiness=verified） |
| Windows AppContainer Integration | 4/4 PASS |
| WorkPackage → Run → Review | 2/2 PASS |
| Session Authority SA1–SA9 | 9/9 PASS |
| Restore Authority RA1–RA5 | 5/5 PASS |
| Action Snapshot ASB1–ASB3 | 3/3 PASS |
| Recovery Budget RB1–RB5 | 5/5 PASS |
| Evidence Finalization EV1–EV9 | 9/9 PASS |
| 全部 Demo（poc10–poc12:6） | 11/11 exit 0 |
| `npm run audit:legacy` | ok=true, findings=[] |

## 十一、Git 与 CI

- 分支：`feat/poc-12-6-session-authority-and-evidence-closure`
- 基线：`55fd00c6d02848c60a1523552aa93b2d2d2dca97`
- 提交：
  - `012c4f3` feat(poc-12.6): session authority, parent-owned recovery and evidence atomicity
  - `674cff1` test(poc-12.6): cover session authority, restore facts, budget continuity, immutable bindings and evidence atomicity
  - `f8f84d4` docs(poc-12.6): report, architecture, security, runbook, ADR-138..145, demo and CI
- 代码完成 HEAD：`f8f84d4`（后续仅文档回填提交，不改变代码）

POC-12.2 非 Docker Workflow（`f8f84d4`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51876918722

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51876918722/job/160386902635 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51876918722/job/160386902321 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51876918722/job/160386902541 |

POC-09 CI（Docker，`f8f84d4`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51876918690
- Windows platform (DPAPI)：success
- Linux unit + integration / Linux Docker (real containers)：failure（既有真实失败保留：DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN；未修绿、未跳过、未放宽断言）
- DW9/DW10 错误映射未在本阶段修改，原测试保留原样。

## 十、POC-13 准入

**POC-12.6 单 Agent Session/恢复/证据收口通过（带限制）。**
**POC-13 正式多 Agent 并行执行不具备准入**；下一阶段先做 Agent Principal / Membership / Role Assignment /
Meeting / Mandate 等组织模型，再扩展受控多 Agent。

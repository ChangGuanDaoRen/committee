# ADR-134：Model Response / Action 持久化与 Turn Recovery

## 状态
Accepted（POC-12.5）

## 决策
- 每次 Model Request 使用稳定 `requestId = mreq-<runId>-<turn>`。
- 模型返回后先保存 `agent_action_snapshot`（Append-only，含 Action JSON、Action Hash、
  Response Hash、Request/Turn/Session/Run/Engine 绑定）与 `action_persisted` Checkpoint，
  然后才应用 Action。
- `agent_model_turn` 记录 prepared / dispatch_started / response_received / action_persisted /
  action_applied / settled / outcome_unknown / failed，状态单调推进。
- Checkpoint 保存 pendingAction（含 requestId / turn / action / actionHash / snapshotId /
  responseHash），恢复时从 pendingAction 继续，不重新调用已结算模型。
- Tool 结果写回后立即保存 `after_tool_result` Checkpoint；Checkpoint 失败不得报告成功。
- `onEvent` 是同步持久化回调合同；返回 Promise 视为违约。
- 模型超时、Tool UNKNOWN、Checkpoint/Session 持久化失败均转 `outcome_unknown`。

## 后果
模型响应已结算但 Action 未落盘的崩溃窗口被消除；恢复不会静默跳过模型决定。

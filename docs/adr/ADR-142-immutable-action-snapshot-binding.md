# ADR-142：Immutable Action Snapshot Binding

## 状态
Accepted（POC-12.6）

## 决策
Action Snapshot 的不可变绑定字段：Snapshot ID、Request ID、Session ID、Run ID、Turn、Action Type、
Action Hash、Response Hash、Engine Build Hash。任何不一致返回 `ACTION_SNAPSHOT_CONFLICT`，不得当作
Replay 成功。Model Turn 同样绑定 Request/Session/Run/Turn/Engine Build，使用严格状态机
（prepared → dispatch_started → response_received → action_persisted → action_applied → settled；
failed/outcome_unknown 为终态），禁止回退和终态覆盖。

Checkpoint 引用的 Action Snapshot 必须存在且 Request/Session/Run/Turn/Build/Response/Action Hash 一致；
每个应存在的 Model Request 必须有匹配 Model Turn，缺失即 Quarantine。

# ADR-149：Immutable Model Turn Evidence Fields

## 状态
Accepted（POC-12.7）

## 决策
Model Turn 除身份绑定（Session/Run/Turn/Engine Build）外，已持久化的结果证据字段同样不可变：
`providerResultState`、`responseRef`、`responseHash`、`actionSnapshotId`、`actionHash`、`usage`（Canonical JSON 规范化比较）、`settledAt`。

仅允许 `null → 确定值` 的一次性补充；已确定值再次写入逐字段比较，不一致返回 `MODEL_TURN_CONFLICT`。状态机保持单调且终态不可覆盖。读取、比较、写入在 SQLite `BEGIN IMMEDIATE` 事务内完成，避免并发产生互相矛盾的事实；重复请求只有全部不可变字段一致才算幂等 Replay。

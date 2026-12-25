# ADR-127：Checkpoint Snapshot and Recovery Semantics

## 状态
Accepted（POC-12.4）

## 决策
Checkpoint Schema v2 保存真实恢复快照：
- Conversation Snapshot（上限 256KB，敏感正文不无条件落库）；
- Context Manifest ID/Hash、Context Snapshot Hash；
- 已完成 Tool Call IDs、Tool Invocation Refs、Tool Results；
- 已结算/未结算 Model Request IDs、Pending Tool Invocation IDs；
- Budget、Deadline、Engine Build Hash。

恢复规则：
- 未派发请求可继续；
- 已派发未结算请求 UNKNOWN，禁止重发；
- 已完成工具使用原结果，不重复执行；
- 未确认工具 UNKNOWN，Quarantine；
- 已取消/已完成/失败、Hash 不匹配、Deadline 过期、Session 不完整均不得恢复。

数据库级 Append-only；Checkpoint 与 Session `lastCheckpointId` 同事务。

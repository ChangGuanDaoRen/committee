# ADR-146：Independent Session Checkpoint Content Read Authorization

## 状态
Accepted（POC-12.7）

## 决策
固定 Action Catalog 新增 `runtime.run.checkpoint.content.read`，与 `runtime.run.read`、`runtime.run.events.read` 严格分离：

- `runtime.run.read` 只能读取脱敏 Checkpoint 元数据与 Session 信息；
- `runtime.run.events.read` 只能读取事件元数据（Event ID / Type / Sequence / Run / CreatedAt），不返回 payload；
- 完整 Conversation Snapshot、Pending Action、Tool Results 等敏感内容必须由 `runtime.run.checkpoint.content.read` 明确授权。

所有路径统一走 Trusted ActorContext、Session 归属 Principal、Active Membership、Committee Scope、Organization Policy；默认拒绝，缺权限不降级。不存在 Session 与无权 Session 统一返回 `RUNTIME_SESSION_FORBIDDEN`，不提供存在性探测差异。

# ADR-140：Context Revalidation Before Resume

## 状态
Accepted（POC-12.6）

## 决策
每次恢复都必须重新调用 Parent Context Resolver，验证当前 Actor、Active Membership、有效 Mandate、
WorkPackage、Context Manifest Hash、Source Scope、来源实际正文 Hash、Tool Scope、Engine Build Hash、
原始 Deadline 与预算。身份/来源/授权变化时保留原 Checkpoint 并 Quarantine，不静默更新身份或权限。

Runtime Supervisor 与 Agent Engine 的恢复语义保持一致；Controlled Worker Adapter `resume:false`
保持不变，Runtime Resume 在 Adapter 不支持时继续拒绝。

# ADR-131：Parent Context Resolver 身份绑定与 fail-closed

## 状态
Accepted（POC-12.5）

## 决策
`AgentContextResolver` 是 Agent Launch Context 唯一来源，并强制：
- `actorContext.principalId === run.principalId`，且 ActorContext 由本实例 Authenticator 校验；
- Run 的 Membership 必须是当前 Committee 下的 Active Membership，且 Membership ID 一致；
- Run 的 Mandate 必须存在、Active、未撤销、属于当前主体与 Committee、未过期，并覆盖
  `runtime.run.start` / `knowledge.document.read` 所需的 Action 与 Resource Scope；
- Context Manifest 必须属于当前 WorkPackage，Hash 可由 Payload 重新计算验证，来源必须
  在 Allowed Source Scope 内；
- 每个来源经 Knowledge Policy Gate 重新授权，经 Knowledge Source Service 重新读取，
  对实际正文重新计算 SHA-256 并与 Manifest 比较（不信任 Adapter 自报 Hash）；
- Tool Scope 由 Tool Registry + Tool Authorization Provider 计算；缺少 Registry 或
  Authorizer 时拒绝，而不是默认允许；
- Engine Build Hash、Budget、Deadline 缺失或非法时拒绝；
- Launch Context 深层只读，Context Snapshot Hash 覆盖身份、Membership、Committee、
  Mandate、Source Scope、Tool Scope、Manifest、来源 Hash、Engine Build、Budget、Deadline 与任务引用。

## 后果
任何调用者 metadata、Worker 自报字段或缺失的授权器都不能扩大 Agent 上下文权限。

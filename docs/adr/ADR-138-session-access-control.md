# ADR-138：Session Access Control and Sensitive Content

## 状态
Accepted（POC-12.6）

## 决策
公开 `agentSessions` Facade 必须统一验证：
- ActorContext 由本实例 Authenticator 签发；
- Session 存在且属于当前 Principal（无归属统一 `RUNTIME_SESSION_FORBIDDEN`，不泄漏存在性）；
- Actor 在 Session Committee 有 Active Membership；
- Organization Policy 对 Session/Run 资源 Allow。

`list` / `integrity` 必须显式给出 `committeeId`，只返回当前 Principal 在该委员会的 Session；
`events` 需要 Event 读取授权；`latestCheckpoint` 默认只返回元数据，完整 Conversation /
Pending Action / Tool Result 需要额外的内容读取授权。底层 Store 与 CheckpointManager 不通过公开 Facade 暴露。

# ADR-153：Deep Session Integrity Validation

## 状态
Accepted（POC-12.8）

## 决策
`AgentSessionStore.checkDetailedRelationships(scope)` 在只读范围内验证：
- Session ↔ Checkpoint（同 Session、Principal、Committee、Run）；
- Checkpoint 实际 `conversation_snapshot_json` 重算 SHA-256 与 `conversation_hash`/`snapshot_hash` 一致；
- Checkpoint ↔ Action Snapshot 全字段（Request/Session/Run/Turn/Action Type/Action Hash/Response Hash/Engine Build + Action JSON 重算）；
- Model Turn ↔ Action Snapshot 对应关系；
- Event Sequence 连续性（缺号/重复/异常起始）。

公开 `agentSessions.integrity()` 统一返回 `problems`（含 `reasons` 兼容字段），不可用返回 `status:'unavailable'`、`ok:null`；局部异常不泄露其他主体/委员会详情。

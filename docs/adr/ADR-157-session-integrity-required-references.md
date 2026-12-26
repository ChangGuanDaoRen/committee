# ADR-157：Session Integrity Required References and Missing-Fact Handling

## 状态
Accepted（POC-12.9）

## 决策
`AgentSessionStore.checkDetailedRelationships(scope)` 与 `CheckpointManager.validateCheckpoint()` 不再把空/null/非法 Hash 或缺失引用当作静默通过：
- `action_persisted` / `action_applied` 必须具有有效 Action Snapshot、Action Hash、Response Hash；
- Checkpoint 内容与 `conversation_hash` / `snapshot_hash` 缺一不可，必须为合法 64 位 SHA-256 且与实际 JSON 重算一致；
- `pending_action_json` / `pending_action_hash` / `action_snapshot_id` / `action_hash` / `response_hash` / `engine_build_hash` / `pending_action_turn` 与 Action Snapshot 全字段绑定；
- 畸形 JSON 返回稳定问题代码（`CONVERSATION_SNAPSHOT_INVALID_JSON`、`ACTION_SNAPSHOT_INVALID_JSON`、`PENDING_ACTION_INVALID_JSON`），不抛未处理异常；
- 公开 `integrity()` 同时返回 `problems` 与 `reasons`，范围外异常不泄露；数据库不可读返回 `unavailable` 与 `ok=null`；扫描只读，不修复/删除原始事实。

# POC-12.7 运行手册

## 1. Session 内容读取
- 元数据：`agentSessions.latestCheckpoint(actor, { sessionId })`（需 `runtime.run.read`）；
- 事件元数据：`agentSessions.events(actor, { sessionId })`（需 `runtime.run.events.read`，不含 payload）；
- 完整内容：`agentSessions.latestCheckpoint(actor, { sessionId, includeContent: true })`（需 `runtime.run.checkpoint.content.read`）；
- 完整性：`agentSessions.integrity(actor, { committeeId })`，返回 `scope/integrityScope/status/ok/unavailable`。

## 2. Run Deadline 与恢复
- `requestRun` 的 `maxWallClockMs` 必须在 1..3600000；原始预算与绝对 Deadline 持久化于 `RunRequested` 与 `run_projection`；
- 历史 Run 原始 Deadline 为 NULL 时保持 unavailable/quarantine，不得用当前全局预算补造；
- 有效 Deadline = `min(originalRunDeadline, checkpointDeadline, currentAuthorizedDeadline)`。

## 3. Model Turn / Evidence 故障
- `MODEL_TURN_CONFLICT` / `MODEL_TURN_TERMINAL`：保留现场，不自动重试或覆盖；
- `MODEL_EVIDENCE_UNAVAILABLE` / `TOOL_JOURNAL_UNAVAILABLE`：必需证据 fail-closed，拒绝 Review/Complete；
- `WORK_REVIEW_STALE`：重新 finalizeEvidence 并重新独立复核；
- `Evidence Snapshot + Finalization Event` 单事务；跨 Store 读取事实须如实记录可用性。

# POC-12.6 Session 与恢复运行手册

## 1. 公开 Session 查询
所有查询必须提供已验证 ActorContext：
```js
agentSessions.get(actor, { sessionId })
agentSessions.list(actor, { committeeId, limit: 50 })
agentSessions.events(actor, { sessionId })
agentSessions.latestCheckpoint(actor, { sessionId })
agentSessions.latestCheckpoint(actor, { sessionId, includeContent: true })
agentSessions.integrity(actor, { committeeId })
```

## 2. 恢复资格
```js
await agentSessions.inspectRecoveryEligibility(actor, { sessionId, runId })
await agentSessions.requestResume(actor, { sessionId, runId })
await agentSessions.reconcileResume(actor, { sessionId, runId })
```
不要传入 `runtimeFacts` / `expected` / `runStatus` / `deadlineAt` / `ledger` / `journal`；这些值由 Parent 读取。
`executeResume` 仅内部 Supervisor 使用；Adapter `resume:false` 时返回 `RUNTIME_CAPABILITY_UNSUPPORTED`。

## 3. 常见 Quarantine 原因
`RUN_NOT_FOUND`、`RUN_FACTS_UNAVAILABLE`、`SESSION_RUN_MISMATCH`、`LEDGER_UNAVAILABLE`、
`TOOL_JOURNAL_UNAVAILABLE`、`CONTEXT_AUTHORITY_CHANGED`、`ENGINE_BUILD_MISMATCH`、
`DEADLINE_EXPIRED`、`MODEL_TURN_MISSING`、`ACTION_SNAPSHOT_MISSING`、`PENDING_TOOL_INVOCATIONS`。

保留现场，不自动重发；`outcome_unknown` 只能走显式 reconciliation。

## 4. Evidence
`workPackages.finalizeEvidence(actor, { committeeId, workId })` 重新读取来源/Artifact/Tool/Run；
Review/Complete 自动重新 finalize；证据变化 → `WORK_REVIEW_STALE` / `WORK_EVIDENCE_INVALID`。

# POC-12.4 Agent Truth and Recovery 架构

## 1. 信任边界

```
External Run Request (untrusted metadata)
  → Parent Runtime Service
  → Agent Context Resolver
      → Organization Snapshot / Membership / Mandate
      → WorkPackage / Context Manifest
      → Knowledge Policy Gate
      → Knowledge Source Service（重新读取 + 重算 Hash）
      → Tool Catalog（Parent 计算可见工具）
      → Engine Bundle Hash
  → Parent-owned Launch Context（只读快照）
  → Controlled Worker / Native Agent Engine
```

Worker 不能决定身份、Membership、Mandate、Source Scope、Tool 授权或 Engine Build Hash。

## 2. 事实链

```
Run ID
  ├─ Model Request ID (mreq-<run>-<turn>)
  │    ├─ Bridge model.request
  │    ├─ Host Model Broker / Usage Ledger
  │    └─ Agent Event Journal / Checkpoint
  ├─ Tool Call ID
  │    ├─ Parent invocationId = f(runId, toolCallId)
  │    ├─ Tool Gateway / Tool Journal
  │    └─ Agent Event Journal / Checkpoint
  └─ Artifact ID
       └─ Artifact Store SHA-256 / WorkPackage Evidence Snapshot
```

## 3. Recovery

`AgentSessionStore` 使用 SQLite WAL；Event/Checkpoint append-only；Checkpoint Schema v2。
`CheckpointManager.restoreSession()` 返回恢复计划；`AgentEngine.run({resumeFrom})` 恢复 Conversation 与已完成 ID，不重复已完成 Tool Call；UNKNOWN/PENDING/Deadline/Hash 不匹配一律 Quarantine。

## 4. Admission / Dispatch

- `run_projection.request_id` 唯一；
- `appendEventsWithOutbox` 事务内检查 `maxConcurrentRuns`；
- `run_outbox` Claim 唯一；
- DispatchStarted 之后不自动重新派发。

## 5. Evidence Snapshot

Artifact 实际 Hash/尺寸、Tool Journal Invocation、Run 状态/Principal/Engine Hash、Manifest/Source Hash、Criteria Definition/Evaluation 统一进入 Review Snapshot；Review 后变化使旧 Review stale。

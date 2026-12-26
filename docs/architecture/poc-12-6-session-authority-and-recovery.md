# POC-12.6 Session Authority 与恢复架构

## Session Facade

```
External Caller
  → Public Agent Session Facade
  → assertTrustedActorContext（本实例）
  → Session Ownership / Active Membership / Committee
  → Organization Policy Gate
  → Session Query Service
  → AgentSessionStore / CheckpointManager（内部私有）
```

- Session List / Integrity 显式 Committee Scope。
- Checkpoint 默认元数据；敏感内容单独授权。
- Runtime / Worker / Supervisor 使用私有设施，不经过公开 Facade。

## Parent-Owned Recovery

```
inspectRecoveryEligibility(sessionId, runId?)
  → Parent Run Store / Usage Ledger / Tool Journal / Session / Org Snapshot
  → Parent Context Resolver（身份/Membership/Mandate/Manifest/Source/Tool/Build）
  → CheckpointManager（Deadline/Hash/Identity/ModelTurn/ActionSnapshot/Runtime Facts）
  → resumeFrom（仅内部）
```

`executeResume` 只能由 Runtime Supervisor 内部发起；公开 Facade 在 Adapter `resume:false` 时拒绝。

## Deadline / Budget

`effectiveDeadline = min(originalRunDeadline, checkpointDeadline, currentAuthorizedDeadline)`；
预算连续从 Checkpoint + Ledger + Journal 计算，Pending/UNKNOWN 不释放额度。

## Evidence Finalization

```
finalizeEvidence
  → 重新授权 Source → Knowledge Source Service / Obsidian CLI → 正文 SHA-256
  → Artifact 实际 Hash/Size → Run 身份/终态/Engine Build
  → Tool Journal 完整读取 → Model Request/Turn 事实
  → insertEvidenceSnapshotWithEvent（Snapshot + Hash + Event 同事务）
```

Review / Complete 重新 Finalization 并比较稳定 Evidence Hash；Manual Review 状态不参与技术 Hash。

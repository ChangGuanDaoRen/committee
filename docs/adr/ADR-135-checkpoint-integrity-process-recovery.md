# ADR-135：Checkpoint 完整性校验与跨进程恢复

## 状态
Accepted（POC-12.5）

## 决策
- Schema v3：Checkpoint 保存完整 Conversation Snapshot（上限 512KB，超限拒绝而不是截断），
  `snapshotHash` 必须等于 `sha256(JSON.stringify(snapshot))` 与 `conversationHash`。
- Engine Build Hash 必须由 Host 注入；缺失不开放 Resume。
- Deadline 必须存在且未过期；外部传入 Deadline 不能延长原 Deadline。
- 恢复前核对 Session/Run/Principal/Committee/Membership/WorkPackage/Manifest 绑定、
  Snapshot Hash、Pending Action Hash、Action Snapshot 引用。
- 恢复必须查询实时事实：Runtime Run 状态、Usage Ledger（dispatchStarted 未结算）、
  Tool Journal（started/outcome_unknown）、Context 权威；有 Journal 事实时，待定 Tool
  由 Journal 对账（succeeded → 复用结果；not_found → 可派发；started/unknown → Quarantine）。
- `outcome_unknown` / `completed` / `failed` / `cancelled` 不自动恢复。
- 真正恢复由独立子进程测试证明：崩溃 → 父进程重开 Store → CheckpointManager →
  Agent Engine resumeFrom → Tool Journal 对账 → 结果与无故障参考执行一致。
- Controlled Worker Adapter 未声明 resume 能力时，Runtime `resumeRun` 仍拒绝恢复。

## 后果
Checkpoint 数量只表示 Evidence Available；Recovery Verified 需要真实跨进程测试证据。

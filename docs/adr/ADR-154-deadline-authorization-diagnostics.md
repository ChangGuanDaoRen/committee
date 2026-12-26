# ADR-154：Original Run Deadline Null Safety and Authorization Diagnostics

## 状态
Accepted（POC-12.8）

## 决策
Parent Recovery Facts 与 CheckpointManager 显式拒绝 `null` / `''` / `0` / 非有限数的 `originalDeadlineAt`，避免 `Number(null)===0` 被误判为历史 Deadline；缺失时稳定 Quarantine `ORIGINAL_RUN_DEADLINE_UNAVAILABLE`。

恢复前仍核验 Active Membership、有效 Mandate、Source/Tool Scope 与 Engine Build。现有 `constraints.maxInvocationMs` 是单次执行/调用约束，不是 Run 级 Deadline；当前授权模型未定义 `currentAuthorizedDeadline`，不伪造该值，保持 fail-closed 与 `min(originalRunDeadline, checkpointDeadline)` 保守约束。

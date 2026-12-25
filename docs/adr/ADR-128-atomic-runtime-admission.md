# ADR-128：Atomic Runtime Admission and Dispatch Claim

## 状态
Accepted（POC-12.4）

## 决策
- Run Admission 在 Run Store 的 `BEGIN IMMEDIATE` 事务中检查活跃 Run，并原子写入 RunRequested + Outbox。
- `run_projection.request_id` 唯一约束保证 Request ID 幂等。
- Dispatch 通过 `run_outbox` 条件 Claim 唯一；`DispatchStarted` 后才调用 Adapter。
- `DispatchStarted`/`Claimed` 的 Run 重启后不自动重派发；无法确认进程时转 `outcome_unknown`。
- `waitForRun` 超时抛出 `RUNTIME_WAIT_TIMEOUT`，不把 running 伪装成 completed。

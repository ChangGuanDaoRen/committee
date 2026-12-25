# ADR-132：Run Request 幂等冲突在数据库事务内裁决

## 状态
Accepted（POC-12.5）

## 决策
- `run_projection.request_id` 唯一；`run_outbox(run_id)` 唯一。
- `appendEventsWithOutbox` 在 `BEGIN IMMEDIATE` 事务内查询 `run_idempotency`；命中时比较
  原 Run 的 `request_fingerprint` 与本次 Fingerprint：相同返回 Replay，不同抛出
  `RUN_REQUEST_ID_CONFLICT`（Runtime 层映射 `RUNTIME_RUN_IDEMPOTENCY_CONFLICT`）。
- Admission（`maxConcurrentRuns`）在同一事务内检查并提交。
- 请求 Fingerprint 只覆盖规范化业务字段（principalId / membershipId / committeeId /
  adapterId / text / workId / riskLevel / maxWallClockMs），不包含任意 metadata。
- 外部 Run Request 的 metadata 走严格白名单（仅 labels），`metadata.agentContext`
  不进入 Outbox、日志、指纹或权限依据。

## 后果
同 Request ID 同 Fingerprint 只产生一个 Run；异 Fingerprint 在并发与重启后都明确冲突。

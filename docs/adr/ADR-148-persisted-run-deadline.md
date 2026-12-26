# ADR-148：Persisted Original Run Deadline

## 状态
Accepted（POC-12.7）

## 决策
Run 创建时严格验证 `maxWallClockMs`（1..3600000 整数），规范化后在 `RunRequested` 持久化事件与 `run_projection` 同时写入 `originalMaxWallClockMs` 与绝对 `originalDeadlineAt`；事件 `recordedAt` 与投影 `created_at` 使用同一时间戳，保证 Event / Projection / Rebuild 一致。
Schema 升至 v5 并显式迁移补列；历史 Run 缺原始 Deadline 时保持 NULL（unavailable），不得由当前全局预算补造或延长。

Context Resolver 与 Parent Recovery Facts 只接受 Run 持久化原始 Deadline；禁止用当前全局配置替代历史事实。
恢复有效 Deadline = `min(originalRunDeadline, checkpointDeadline, currentAuthorizedDeadline)`；当前授权体系 `constraints.maxInvocationMs` 语义是单次执行/调用约束，不是 Run 级 Deadline，因此不将其解释为 Run 总时长，且缺少明确 Run 级授权 Deadline 时不得扩大执行时间。

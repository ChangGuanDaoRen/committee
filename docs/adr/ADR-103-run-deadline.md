# ADR-103：Run Deadline 从 Run.createdAt 起算

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

绝对 Deadline = Run.createdAt + maxWallClockMs；不允许从首次模型请求才起算，
不允许 `Math.max(1000, remaining)` 放宽；Worker 不能修改 Deadline。

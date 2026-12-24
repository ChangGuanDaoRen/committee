# ADR-113：Runtime Scheduler 并发限制

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

默认 `maxConcurrentRuns=1`，由 Host 配置、不由 Worker/Model 设置；活跃 Run
达到上限时拒绝新 Run。Run 终态或进程已终止并清理后释放槽位；outcome_unknown
但进程仍运行时不得视为可安全启动。

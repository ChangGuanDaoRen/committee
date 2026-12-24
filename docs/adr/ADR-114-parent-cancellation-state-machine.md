# ADR-114：Parent 判定取消状态机

- 状态：已实施（POC-12.2）
- 日期：2026-12-24

Worker 的 `confirmed/drained` 仅为辅助证据。Parent 必须确认 Host 活跃请求排空、
无不可取消副作用、进程树终止与 PID 消失；否则 outcome_unknown。

# ADR-097：真实模型 Live Smoke 锁定

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

真实模型调用只能通过单独的手工命令（计划中的 `model:live-smoke`），默认关闭、显式开关、
只发合成 Prompt、CI 永不运行、无凭据时报告 unavailable。POC-12 不执行真实模型请求。

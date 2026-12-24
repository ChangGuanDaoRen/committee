# ADR-096：Run Outcome Unknown 与取消语义

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

模型请求超时、Worker 退出无终态、取消未确认都进入 `outcome_unknown`；不自动重试、不推断成功或失败。
取消必须收到 Worker 的 `run.cancelled.confirmed` 才能标记 cancelled；否则保持 unknown 并清理进程树。

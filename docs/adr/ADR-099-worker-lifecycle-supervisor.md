# ADR-099：Worker 生命周期必须验证真实退出

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

禁止用 `child.killed` 或 `!process` 证明已清理。终止流程：请求停止 → 等待
exit → 检查 Worker PID 是否存在 → 释放 Workspace；无法确认时记录
`process_termination_unknown`，不显示清理成功。

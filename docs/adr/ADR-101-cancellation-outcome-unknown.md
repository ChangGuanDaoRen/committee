# ADR-101：取消必须确认排空，否则转 outcome_unknown

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

Worker 收到 cancel 后停止接受新请求，等待活跃 Model/Tool 请求排空；只有
`confirmed=true && drained=true` 才允许 Parent 标记 cancelled。存在未解决
requestId 或外部副作用未知时，保持 outcome_unknown，不伪造取消成功。

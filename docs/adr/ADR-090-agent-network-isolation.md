# ADR-090：Agent Worker 默认无网络

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

AppContainer 零 capability；Worker 不允许创建 HTTP Client、访问本机服务或任意网络。
未来如需联网，必须另行设计受限网络代理，不得直接开放宿主网络。

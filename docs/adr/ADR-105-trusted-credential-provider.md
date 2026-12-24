# ADR-105：Trusted Credential Provider

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

Provider 通过宿主 `credentialProvider` 闭包取凭据；凭据不进入 Worker 环境、
Launcher 参数、Bridge、SQLite、日志、Error Details、Artifact 或 Backup。
`describeCapabilities` 只返回是否已配置，不返回值或长度。

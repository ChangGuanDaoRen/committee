# ADR-106：Runtime Evidence 使用 Worker 不可写通道

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

Launcher 把启动证明写到 `runRoot` 下的 proof 文件，而不是 Worker Workspace；
文件路径带 Run nonce，Parent 校验 nonce/runId/launcherPid/SID/Job 后才接受。
Worker stdout 与 Workspace 中的普通 JSON 均不可作为隔离证据。

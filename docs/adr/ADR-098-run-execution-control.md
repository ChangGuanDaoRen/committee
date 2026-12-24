# ADR-098：每 Run 一个 RunExecutionControl

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

每个 Run 由唯一 `RunExecutionControl` 持有：AbortController、deadline、活跃
Model/Tool 请求、Bridge、Launcher 进程、Worker PID、清理与终止状态。Sandbox
Provider 是 Launcher 进程的唯一所有者；Bridge 只接管其 stdio（existingChild）。

## 理由

POC-12 中 Bridge 持有进程而 Provider 的 process 为 null，导致 destroy 无法验证
真实退出。统一所有权后，任何清理都以进程事实为准。

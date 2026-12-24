# ADR-086：Windows AppContainer 作为 Runtime Sandbox Provider

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

新增 `windows-appcontainer` Sandbox Provider，实现现有 Sandbox 合同；只在 win32 且证据有效时可用。
不另建并行 Runtime，而是让 ControlledWorkerAdapter 通过该 Provider 启动 Launcher。

## 理由

POC-11.2 的隔离组件已验证，但未接入 Runtime。直接 spawn Node 子进程不能声称隔离；
复用同一 Launcher 与证据链，才能让 Runtime 真正经过 AppContainer。

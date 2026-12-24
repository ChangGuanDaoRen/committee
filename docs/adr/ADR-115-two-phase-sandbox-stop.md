# ADR-115：两阶段 Sandbox 停止与 Artifact 收集

- 状态：已实施（POC-12.2）
- 日期：2026-12-24

`stopSandbox` 仅验证进程退出并保留 Workspace/Proof/所有权；`finalizeSandbox`
仅在终止确认后删除。终止未知时保留所有权，不释放记录、不删除诊断目录。

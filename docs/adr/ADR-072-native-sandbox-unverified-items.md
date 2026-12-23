# ADR-072：Native Sandbox 未验证项与 readiness

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

逐项记录判据状态：
- PASS：合成敏感文件读取拒绝、工作区仅授权可写、网络默认拒绝、子进程继承隔离、
  Job 内存限制（分配 128MB → 1455）、注册表值读取拒绝、进程树清理。
- UNKNOWN：句柄继承清单（未验证）。

readiness 保持 `partially_verified`，`native_windows_sandbox_readiness` 继续是阻塞维度，
生产 Runtime 不接 Native 沙箱、不开放真实 Shell/MCP/网络。

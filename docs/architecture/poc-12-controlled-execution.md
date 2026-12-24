# 架构：POC-12 单 Agent 受控执行

> 最后核实：2026-12-24

## 数据流

WorkPackage（work-package.db）→ Context Manifest（不可变引用 + Hash）→
Run（runtime.db + Outbox）→ ControlledWorkerAdapter → WindowsAppContainerSandboxProvider →
sandbox-launcher.exe（AppContainer/Job/句柄/环境白名单）→ controlled-worker（Node，零网络）→
`bridge.model.request` → Host Model Broker → Provider（Fake/真实）→ 响应回 Worker →
`bridge.tool.request` → Host Tool Proxy → Tool Gateway → Knowledge/Tool →
Worker `run.completed` → Artifact Store（SHA-256）→ WorkPackage linkArtifact → review_required。

## 关键边界

1. **Worker 无网络、无 Shell、无 MCP、无原生文件工具**；唯一工具入口是 `bridge.tool.request`。
2. **Host Model Broker 独立于 Worker**：凭据只在宿主 Provider；Worker 只能引用 providerId。
3. **Runtime 接入证据**：Launcher 在 Resume 前写 `start-record.json`（AppContainer Token + Job 归属），
   父进程验证后才启动 Bridge；`runtime-integration.json` 绑定 runId/launcher hash/source hash/时间。
4. **Artifact**：只收集 `outputs/` 下普通文件；拒绝符号链接/目录/超 8MB；保存后 Hash 校验。
5. **outcome_unknown**：Worker 退出无终态、模型超时、取消未确认都保持 unknown，不自动重试。

## 与 POC-11.2 的关系

POC-11.2 只验证「隔离组件」（12 项判据）。POC-12 把它接入 Adapter：
`native_windows_sandbox_readiness`（组件）与 `external_runtime_execution_readiness`（Runtime 接入）
是两个独立维度；`production_readiness` 仍为 `not_ready`。

# POC-12 安全审计

> 最后核实：2026-12-24

## 已实现并有测试的边界

| 边界 | 证据 |
|---|---|
| Worker 环境无 API Key | Launcher env allowlist + CW1/WI1；`ENV_FAKE_SECRET=UNSET` |
| Worker 无网络 | AppContainer 零 capability；网络判据 PASS |
| Worker 无 Shell / MCP / 原生文件工具 | Controlled Worker 只依赖 Node 内建 + stdio Bridge；Adapter manifest `nativeTools=false` 等 |
| Provider 不可由 Agent 指定 | Model Broker 拒绝 `baseURL/endpoint/headers/apiKey/proxy`（MB2） |
| Provider 凭据不进入 Bridge/SQLite/Artifact | Provider 只在宿主；Broker 返回不含凭据；日志脱敏测试 |
| Tool 只能经 Gateway | Worker 只发 `bridge.tool.request`；Adapter proof 校验；Host Proxy 重建 ActorContext |
| Run 身份不采信 Worker | 工具/模型请求均按 runId 由宿主重建上下文 |
| Artifact 路径与 Hash | outputs/ 普通文件、拒绝链接/目录/超限、SHA-256 |
| 超时不伪造终态 | Worker 请求超时 → outcome_unknown；不自动重试 |
| 取消需确认 | `run.cancel` → 等 `run.cancelled.confirmed`；未确认保持 unknown |

## 明确未验证

- 真实模型 Provider（未执行真实 API 调用）。
- 跨用户 / 跨机器 / 对抗性渗透。
- 真实 Vault 写入（`live_write_not_verified`）。
- Docker 安全隔离（原有失败未修复）。
- SQLite 加密（`sqlite_encryption_unavailable`）。

**结论：安全边界是组件级 + Fake Provider 验证，不是生产级安全认证。**

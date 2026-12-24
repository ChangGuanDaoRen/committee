# ADR-092：Tool Gateway 是 Agent 工具副作用的唯一入口

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

Worker 不包含 Shell/MCP/原生文件/网络工具；只能通过 Bridge 发 `bridge.tool.request`。
Host Tool Proxy 用 Parent 保存的 Run ActorContext 重新授权，并校验 Run Proof。

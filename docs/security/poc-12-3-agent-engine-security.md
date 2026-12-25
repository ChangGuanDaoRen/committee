# POC-12.3 Agent Engine 安全审计

## 1. 威胁模型

| 威胁 | 控制 |
|---|---|
| 知识文档 Prompt Injection | 来源正文只在 `<untrusted-source>`，System Policy 不拼接来源；固定模板 |
| 工具结果提权 | Tool Result 标记 `trust=untrusted`，不进入 system |
| 模型伪造身份/授权 | `validateToolCall` 拒绝 principalId/committeeId/mandateIds/proof/authorization 等字段；Parent Gateway 再次授权 |
| 模型调用 Shell/MCP/网络 | Agent Registry 只含 Parent 注入的 Committee 工具；Worker 无 Shell/MCP/网络能力 |
| 模型自我审批 | WorkPackage complete 必须独立 reviewId；Reviewer 不能是执行 Agent |
| Context 越权 | Context Builder 拒绝未在 Source Scope 内来源 |
| 无限循环/预算穿透 | maxAgentTurns / maxModelRequests / maxToolInvocations / maxWallClockMs 多层检查 |
| 重复工具副作用 | Checkpoint 记录已完成 Tool IDs；Provider requestId 幂等；Tool Gateway 审计 |
| 重启盲重派发 | DispatchStarted Run → outcome_unknown，禁止自动重派发 |
| Worker 伪造 AppContainer 证据 | Parent Native Helper 独立查询真实 Token/SID/Job；Launcher Proof 仅作输入 |
| PID 重用 | Helper 读取进程创建时间与 start-record createdAt 比对 |
| Artifact 路径/符号链接 | Parent 只收集 outputs/ 普通文件，拒绝 symlink/越界/超限，重算 SHA-256 |
| 凭据泄漏 | Worker 不保存 API Key；Endpoint 由 Broker 固定；日志不输出密钥 |

## 2. 已验证恶意输入

- 文档要求忽略系统指令；
- 文档要求读取其他 Vault；
- 模型输出 `shell` / `governance.appoint`；
- 模型伪造 ActorContext / Mandate / Authorization；
- 超长输出与非法 JSON；
- Agent 自审；
- 无 Membership/无授权 Reviewer；
- 旧 Review 绑定新 Evidence/Criteria；
- Worker 崩溃/协议违规。

## 3. 未验证

- 真实商业模型 API 的 Prompt Injection 行为；
- 真实 Vault 写入路径；
- 跨用户/跨机器 Token 查询；
- 生产 DPAPI / HSM 证据密钥；
- Docker 隔离（历史失败保留）。

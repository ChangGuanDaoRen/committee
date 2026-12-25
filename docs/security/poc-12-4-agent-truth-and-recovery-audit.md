# POC-12.4 Agent Truth and Recovery 安全审计

## 控制项

| 威胁 | 控制 |
|---|---|
| 调用者伪造 Principal/Membership/Committee | Parent Context Resolver 只读 Run/Org Snapshot；metadata.agentContext 忽略 |
| 调用者伪造 Source Scope | WorkPackage Manifest + Knowledge Policy Gate；来源重读 Hash 校验 |
| 调用者伪造 Engine Build Hash | Parent `computeEngineBundle()`；Checkpoint/Context 绑定 |
| Worker 自报 Tool 授权 | 只产生 `AgentToolCallRequested`；Tool Gateway/Journal 是唯一授权事实 |
| Tool 重放副作用 | `invocationId = f(runId, toolCallId)` + Gateway 幂等 |
| Model 重发 | `mreq-<runId>-<turn>` + Usage Ledger 状态 |
| Tool UNKNOWN 被改写 | Adapter 读取 `payload.outcomeUnknown`；Run 转 `outcome_unknown` |
| Checkpoint 篡改/恢复伪造 | Schema v2 Hash、Append-only 触发器、Hash/Build/Deadline 校验 |
| Session 持久化失败 | 不能静默忽略；Run 转 `outcome_unknown` 并记录结构化错误 |
| Admission 竞态 | 数据库事务内活跃 Run 检查 + `request_id` 唯一约束 |
| 重复 Dispatch | Outbox 条件 Claim |
| Review 后证据变化 | Evidence Snapshot 重新计算，旧 Review stale |
| Engine Bundle 偷换 | 白名单安装 + 逐文件 Hash 校验 |

## 未验证/限制

- 真实模型 API Prompt Injection；
- 真实 Vault 写入；
- 跨用户/跨机器 Token/Job；
- SQLite 未加密情况下的长期敏感会话；
- Docker 隔离历史失败保留。

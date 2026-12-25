# POC-12.5 单 Agent 执行安全审计

| 威胁 | 控制 | 测试 |
|---|---|---|
| ActorContext 与 Run Principal 不一致 | Resolver 显式比较并拒绝 | CR8 |
| Run Membership 过期/变更 | Active Membership + Membership ID 一致校验 | CR7/CR9 |
| Mandate 失效/越权 | 状态/撤销/过期/主体/Committee/Action/Resource/Source 覆盖校验 | CR5/CR10/CR11 |
| Manifest 篡改/串用 | Payload Hash 重算 + WorkPackage 绑定 | CR12/CR13 |
| 来源内容漂移 / Adapter 假 Hash | 重新读取 + 正文重算 SHA-256 | CR3/CR15 |
| 缺失授权器导致默认放行 | 缺 Knowledge Gate / Tool Registry / Authorizer / Build Hash / Budget → 拒绝 | CR16–CR18 |
| 调用者伪造 metadata | metadata 白名单；agentContext 丢弃；指纹不含任意 metadata | CA1/CR20 |
| Request ID 并发冲突 | 事务内 Fingerprint 比较 + 唯一索引 | RID1–RID5 |
| Admission 竞态 / 僵尸 Run | 同事务 Admission + Outbox 回滚 | RID3/RID5 |
| Outbox 缺失/重复/不一致 | fail-closed 拒绝派发 | OB1–OB4/OB9 |
| Claim 竞态 / 重启重派发 | 条件 Claim + 条件状态转移 + DispatchStarted 检查 | OB5–OB8 |
| 模型响应已结算但 Action 丢失 | Action Snapshot + action_persisted Checkpoint 先落盘 | DM1/PR1 |
| Tool 重放副作用 | 稳定 invocationId + Journal 对账（succeeded 复用） | PR2/PR5 |
| Tool UNKNOWN 自动重试 | Journal started/unknown → Quarantine | PR3/INT3 |
| Checkpoint 篡改/截断 | Snapshot Hash 校验 + 超限拒绝 | CP6/CP11/CP12/PR6 |
| Deadline 延长 | Checkpoint Deadline 必填且不可延长 | CP7 |
| 历史来源事件冒充当前证明 | 历史事件不再作为证明；finalizeEvidence 实时重读 | EV1/EV2 |
| Review 后证据变化 | 稳定 Evidence Hash + Complete 前重新验证 | EV2/EV3 |
| 复核人失权 | Membership 复核 + 独立 Reviewer + reviewConfirmed 拒绝 | EV5/RV1/RV6 |
| Engine 安装被替换 | 白名单 + lstat/无链接/无穿越 + Worker 启动 Hash 复核 | EB4/WI1 |

## 未验证/限制

真实模型 API、真实 Vault 写入、跨用户/跨机器 Token/Job、SQLite 加密、Docker 隔离仍为已知限制；
`production_readiness = not_ready`。

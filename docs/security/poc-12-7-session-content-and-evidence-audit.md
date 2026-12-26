# POC-12.7 安全审计

| 威胁 | 控制 | 测试 |
|---|---|---|
| events.read 提升为内容读取 | 独立 `runtime.run.checkpoint.content.read`；events 无 payload | SCA1–SCA3 |
| 无归属/伪造上下文读取内容 | ActorContext + Session Owner + Membership + Policy；统一 FORBIDDEN | SCA4–SCA6、SA1–SA9 |
| 撤销 Membership 后内容仍可读 | 每次读取实时检查 Active Membership | SCA5 |
| 全库 Integrity 状态泄漏 | 范围内只读检查，结果仅含本主体计数与范围异常 | SIS1–SIS3、SA7 |
| 检查不可用被当作 ok | `status:'unavailable'`, `ok:null` | SIS4 |
| 重启后扩大全局预算延长旧 Run | RunRequested/Projection 持久化原始 Deadline；Context Resolver fail-closed | RDP1–RDP6、RA6 |
| 旧库历史 Run 猜测 Deadline | v5 迁移保持 NULL → unavailable/quarantine | RDP5、RDP6 |
| 外部 Resume 参数延长 Deadline | 忽略调用者事实 + min Deadline | RA6、RB1–RB5 |
| Model Turn 结果证据被改写 | 逐字段不可变比较 + 事务 + 严格状态机 | MTI1–MTI9 |
| Model Store 查询失败伪装空数组 | `modelEvidenceStatus='unavailable'`；fail-closed | EV10、EV11 |
| Tool/Model 关键事实未入 Hash | 稳定 Digest 覆盖授权/结果/Provider/Usage/Response/Action | EV12 |
| Manual Review 污染技术 Evidence | 技术 Digest 排除 manual 评估 | EV9 |
| 调用者伪造恢复证明 | 无 `checkpointRecoveryVerified` 参数 | ER2、SA8 |

## 未验证
真实模型 API、真实 Vault 写入、Root Enrollment、正式 Governance、Production Import、SQLite 加密、跨机器/跨用户 Token/Job、Runtime Supervisor Resume 均未验证；`production_readiness=not_ready`。

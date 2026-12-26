# POC-12.6 Session 与 Evidence 安全审计

| 威胁 | 控制 | 测试 |
|---|---|---|
| 无 ActorContext 读取 Session | 所有 Facade 强制实例绑定校验 | SA1 |
| 其他 Principal / Committee 读取 | 归属 + Active Membership + Policy；统一 FORBIDDEN | SA2/SA3 |
| 分页/错误探测其他 Session | List 强制 Committee Scope，仅返回本人可见；不存在统一错误 | SA2/SA3 |
| 读取完整 Conversation / Pending Action | Checkpoint 默认脱敏；内容读取单独授权 | SA5 |
| Integrity 泄漏全库 | scoped integrity 仅本人/委员会范围 | SA7 |
| 公开 Facade Resume | 移除 `restore()`；executeResume 受 Adapter 能力与 Supervisor 限制 | SA6 |
| 调用者伪造 runtimeFacts/expected/runStatus | Parent 重新读取全部恢复事实，调用者输入忽略 | SA8/RA1–RA5 |
| Run 缺失仍恢复 | RUN_NOT_FOUND Quarantine | RA1 |
| Ledger/Journal 不可读 | LEDGER_UNAVAILABLE / TOOL_JOURNAL_UNAVAILABLE Quarantine | RA2/RA3 |
| Membership/Mandate 撤销后恢复 | Parent Context 重新校验并 Quarantine/拒绝 | RA4/CR5 |
| Deadline/Budget 重启重置或扩大 | min Deadline + 预算连续性；Agent Loop 自身复核 | RB1–RB5/CP7 |
| Action/Model Turn 绑定篡改 | 不可变字段 + 严格状态机 + 冲突错误 | ASB1–ASB3 |
| Checkpoint 引用错误 Snapshot | Action Snapshot 缺失/不一致 Quarantine | CP9/ASB3 |
| Evidence Snapshot 无 Event | 同事务提交，失败整体回滚 | EV7 |
| Evidence Snapshot 篡改 | Snapshot Hash 重算验证 | EV8 |
| Review 后证据变化 | Complete 前重新 Finalization；Stale | EV2/EV3 |
| Manual Review 污染技术证据 | 技术 Evidence Hash 排除 manual 状态 | EV9 |
| 调用者伪造 Recovery Readiness | 移除 checkpointRecoveryVerified 参数，只由证据计算 | ER2 |

## 未验证
真实生产模型/Vault/Root/治理/SQLite 加密/跨机器 Worker 仍未验证；`production_readiness=not_ready`。

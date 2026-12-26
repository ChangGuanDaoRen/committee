# POC-12.8 安全审计

| 威胁 | 控制 | 测试 |
|---|---|---|
| 单事实源空结果伪装全部为空 | 逐 Request ID 对账 Ledger / Model Turn / Events | MSR1–MSR6 |
| 模型响应自报 Provider / Provider 不一致 | Parent 绑定 `provider_id`，`providerVerified` 入 Digest | MSR1、MSR5 |
| Ledger UNKNOWN 被 Model Turn settled 掩盖 | `LEDGER_UNKNOWN_TURN_SETTLED` 冲突，拒绝 Review | MSR4 |
| Usage 不一致 / 单侧缺失 | `USAGE_MISMATCH` / `LEDGER_WITHOUT_MODEL_TURN` / `MODEL_TURN_WITHOUT_LEDGER` | MSR2、MSR3 |
| Tool Result Hash 为 null | 从真实 `result_json` 计算 Hash/Ref/State；Digest 覆盖 | MSR1、MSR7；EV12 |
| 1000 条误判截断 | 移除数量阈值，仅识别显式截断合同 | MSR8 |
| 原始结果正文泄露 | Evidence 仅含 Hash/Ref/State，不含 `result` | MSR1 |
| Checkpoint/Action Snapshot 跨 Session/Run | 深层关系与内容 Hash 校验 | SID1–SID4 |
| Event Sequence 缺号/重复 | 连续性验证 | SID5 |
| 局部 Integrity 结果丢失问题列表 | 统一 `problems` + `reasons` | SID1–SID6；SA7 |
| `Number(null)===0` 延长历史 Run | 显式 null/invalid 防护 + `ORIGINAL_RUN_DEADLINE_UNAVAILABLE` | DAR1；RDP5/RDP6 |
| Mandate 到期 / Membership 撤销仍可恢复 | 实时 Membership/Mandate/Policy 校验 | DAR3 |

## 未验证
真实模型 API、真实 Vault 写入、Root Enrollment、正式 Governance、Production Import、SQLite 加密、跨机器/跨用户 Token/Job、Runtime Supervisor Resume 均未验证；`production_readiness=not_ready`。

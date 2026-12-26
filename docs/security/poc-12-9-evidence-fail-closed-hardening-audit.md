# POC-12.9 安全审计

| 威胁 | 控制 | 测试 |
|---|---|---|
| Event 读取失败被当作无请求 | `eventsStatus` 进入 `unavailableSources`；必需来源不可用即 `unavailable` | MSR8 |
| Event 单边 Request ID 被标记为一致 | `EVENT_WITHOUT_LEDGER_OR_MODEL_TURN` / 重复 / 非法事件标记 | MSR8 |
| 多请求 Usage 无法逐条证明 | Ledger v2 `settlements[requestId]` + Model Turn + 累计双重对账 | MSR9 |
| 历史 v1 Ledger 被虚构明细 | `settlementsAvailable=false` + `HISTORICAL_USAGE_UNAVAILABLE` fail-closed | MSR10 |
| 全局首 Provider 推断所有请求 | Parent Broker 按 Request ID 绑定 Provider，三方核对 | MSR1、MSR5、MSR11 |
| 多 Run 聚合被后一个 no_requests 覆盖 | 单调状态聚合 + `modelReconciliations[]` 全量入 Digest | MSR12 |
| Integrity null/空值绕过必需引用 | `TURN_REQUIRED_ACTION_SNAPSHOT_MISSING` / `CHECKPOINT_ACTION_SNAPSHOT_MISSING` / Hash 缺失非法检查 | SID7、SID8、CP13 |
| 畸形 JSON 导致未处理异常 | 稳定 `*_INVALID_JSON` 问题代码，不抛异常、不修复 | SID9、SIF1 |
| Tool 截断/损坏结果被当作正常 | `truncated`/`complete:false`/`resultState='corrupt'` 均不可用；1001 条完整统计 | TE1–TE6 |
| 原始 Tool Result 正文泄露 | Evidence 仅含 Hash/Ref/State | TE4 |
| 重启后延长非终态 Run Deadline | 持久化 `originalDeadlineAt` + 跨实例回归 | DAR5、DAR6 |

## 未验证
真实模型 API、真实 Vault 写入、Root Enrollment、正式 Governance、Production Import、SQLite 加密、跨机器/跨用户 Token/Job、Runtime Supervisor Resume 均未验证；`production_readiness=not_ready`。

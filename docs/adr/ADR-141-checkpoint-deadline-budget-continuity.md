# ADR-141：Checkpoint Deadline and Budget Continuity

## 状态
Accepted（POC-12.6）

## 决策
恢复有效 Deadline = `min(originalRunDeadline, checkpointDeadline, currentAuthorizedDeadline)`。
任何一个必需 Deadline 缺失/非法/过期，或调用者试图延长 → Quarantine / 拒绝恢复。

恢复预算必须从 Checkpoint 预算快照、已完成/未结算 Model Request、已完成/Pending Tool Invocation、
Runtime Usage Ledger 与 Tool Journal 综合计算已用额度；UNKNOWN 不释放预算，Pending 计入已用额度，
进程重启不得扩大或清零 Model/Tool/Output 预算。Agent Loop 自身也执行该验证，不只依赖 Facade。

# WorkPackage 对账威胁模型（POC-11.1）

> 最后核实：2026-12-23

| 威胁 | 防护 |
|---|---|
| 对账自动改状态掩盖问题 | reconcile 只记事件；不改状态；建议需显式 submitForReview |
| outcome_unknown 被当完成 | 对账 + 审计 + submitForReview 三处拒绝 |
| 伪造工单引用不存在的 Run | 对账 RUN_MISSING、审计 WORK_RUN_LINK_MISSING |
| 进程崩溃造成半更新 | 单库事务 + 引用可缺失；对账可发现并重新链接 |
| 对账事件被篡改 | work_event 只追加（触发器） |
| 对账泄漏其他委员会工单 | 门禁 knowledge.work.read + committeeId |

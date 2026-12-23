# ADR-068：WorkPackage 跨 Store 一致性策略

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

不引入跨库分布式事务。采用：
1. 每个 Store 自己是该事实的权威来源；跨 Store 只存引用。
2. 只读对账 `work-reconciliation.scan()`：把不一致分类为「孤儿引用 / 可推进建议 / 需人工复核」。
3. `reconcile()` **只记录事件**，不自动改变工单状态。
4. Integrity Auditor 增加 `work` 域，把不一致作为 Findings 暴露。
5. 只有「所有关联 Run 终态且无 outcome_unknown」时才给出 `ready_for_review` 建议，
   必须由调用方显式 `submitForReview`。

## 理由

自动修复状态等于用猜测覆盖历史；outcome_unknown 不能自动判定成功或失败。

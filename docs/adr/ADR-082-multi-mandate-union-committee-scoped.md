# ADR-082：多 Mandate 来源并集，但按委员会过滤

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

- `evaluateOrganizationPolicy` 收集**所有**满足条件的 Mandate（不再只返回第一个）。
- Knowledge Policy Gate 只从「属于目标委员会」的命中 Mandate 计算来源覆盖。
- 多个 Mandate 的 `sourceIds` 形成并集；`projectIds` 作为额外约束。
- 跨委员会 Mandate 不参与知识授权。

## 背景

POC-11.1 的评估器返回单个 Mandate，导致「一个来源一条 Mandate」的主体只能读其中一个来源；
同时知识门禁的跨委员会检查在遇到多委员会主体时可能误判。

## 后果

- `allowedSourceIds` 返回并集。
- 委员会过滤在知识门禁内完成（不是全局评估器），避免破坏 Root 的组织级 bootstrap Mandate。

# ADR-030：治理规则激活门禁，且实现不得代填制度参数

- 状态：已实施（POC-08）
- 日期：2026-12-22

## 背景

POC-05 只有候选规则，没有完整生命周期与激活门禁。风险是：实现者可能顺手「填一个合理的默认值」然后激活规则——那等于替用户决定了治理制度。

## 决策

1. 完整生命周期：`draft → candidate → validated → approved → activation_pending → active`，任意 → `suspended` → `retired`。
2. 严格状态转移表；非法跳转抛 `GOVERNANCE_RULE_INVALID_TRANSITION`。
3. `register` 对 `quorum / threshold / abstention / tieBreak / secretBallot / proxyVoting / chairPowers` **一律存 `null`**，不填任何默认值。
4. 激活门禁 7 项：状态、指纹、审批证据、**制度性参数齐全**、依赖规则、无冲突 active、**用户已批准**。
5. 默认 `userApprovedActivation = false`，`activate()` 抛 `GOVERNANCE_ACTIVATION_LOCKED`。
6. 冲突检查必须用本管理器的 `listAll()`（`allRules` 漏传不得跳过）。

## 理由

1. 法定人数、通过门槛、弃权、平票是**制度选择**，不是技术参数。实现者无权决定。
2. 指纹覆盖制度性参数：改了门槛就是改了规则，必须重新审批。
3. `allRules` 默认 null 导致跳过冲突检查是 fail-open，必须修。

## 代价

- 本阶段永远 `NO FORMAL GOVERNANCE RULE ACTIVATED`。
- 用户必须提供全部制度参数才能激活。

## 验证

`tests/governance/rule-lifecycle.test.mjs`（20 项）：包括「制度性参数不由实现填充默认值」（RL17）、「锁定原因明确说明」（RL8）、「冲突 active 阻止激活」（RL13）。

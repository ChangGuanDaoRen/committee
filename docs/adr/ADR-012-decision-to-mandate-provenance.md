# ADR-012：Decision → Mandate 必须逐字段溯源，且一决议一 Mandate

- 状态：已实施（POC-05）
- 日期：2026-12-21
- 范围：技术决策

## 背景

决议通过后要签发授权。危险做法是「决议通过就自动产生一条宽松 Mandate」，或「决议通过后签发者可以顺手扩大范围」。

## 决策

1. **Decision adopted 不自动产生 Mandate。** 签发仍走完整授权路径。
2. `MandateIssued` 事件增加可选 `basisDecisionId`。
3. 提供 `assertDecisionBasis`：13 项逐字段比对决议里的 `mandateIntent` 与实际签发参数。
4. **一个 Decision 最多对应一个 Mandate**，即使该 Mandate 后来被撤销也不能重用。
5. `org_projection_mandate.basis_decision_id` 带部分唯一索引（`WHERE ... IS NOT NULL`），历史 Mandate 的 NULL 不参与。

## 13 项比对

`granteePrincipalId`、`membershipId`、`basisRoleAssignmentId`、`actions`、`toolIds`、`resourceScope`（三维）、`constraints`（四项）、`validFrom`、`expiresAt`、`delegable`、`maxDelegationDepth`。

任一不同即 `GOVERNANCE_PROPOSAL_INTENT_INVALID`。

## 理由

1. **防扩权**：决议通过的是「只允许 demo.read」，签发者不能顺手加上 `demo.write`。
2. **可追溯**：可以准确回答「这个 Mandate 来自哪个会议、哪个提案、哪次表决、哪项决议」。
3. **防重放**：同一决议不能反复签发，避免「一个决议产生多条授权」。
4. **保留历史合法性**：`basis_decision_id` 为 NULL 的历史 Mandate 仍然合法（POC-03 路径不受影响）。

## 代价

- 提案的 `mandateIntent` 必须提前写得很精确（包括 validFrom/expiresAt），否则决议通过后无法签发。
- 撤销后重新授权需要走新的完整决策过程，不能复用旧决议。

## 替代方案

| 方案 | 否决理由 |
|---|---|
| 决议通过自动签发 | 绕过了授权门禁，且无法表达「通过但不签发」 |
| 只记录 basisDecisionId 不比对字段 | 无法防止「通过小授权、签发大授权」 |
| 允许同一决议签发多个 Mandate | 一个决议可能被反复利用，责任不清 |
| 单独建关联表 | 容易与 Mandate 事实失配；写在事件里更可靠 |

## 验证

- `GV24`：adopted 可签发且投影保存 basisDecisionId。
- `GV25`：rejected 拒绝。
- `GV26`：篡改 actions 拒绝。
- `GV27`：同一 Decision 不能签发第二个 Mandate。
- `GV28`：无 mandateIntent 拒绝。

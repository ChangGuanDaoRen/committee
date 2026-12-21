# ADR-011：治理规则是版本化候选数据，不是可执行表达式

- 状态：已实施（POC-05）
- 日期：2026-12-21
- 范围：技术决策

## 背景

会议制度需要法定人数、通过门槛、弃权规则、平票规则等。两种实现方式：

1. 允许任意 JS / Rego / CEL 表达式作为规则。
2. 用受控数据结构 + 固定枚举。

## 决策

**规则是受控数据结构，只能由固定枚举字段组成；不接受任何表达式。**

并且：

- 规则状态只有 `candidate` / `test_only` / `active` 三态。
- **`active` 一律拒绝注册**（`GOVERNANCE_RULE_ACTIVE_NOT_ALLOWED`）。
- 规则注册后不可原地覆盖，要改必须提升版本。
- 每个 RuleSet 有稳定内容指纹（SHA-256，不含 description）。
- 会议创建时记录具体版本与指纹；重建历史不依赖「当前默认规则」。

## 理由

1. **可审计**：规则对象就是合同，`validateRuleSet` 拒绝未知字段——多一个字段都可能是绕过点。
2. **可枚举**：`quorumMethod` / `tallyMethod` / `tieBreaking` 都是固定枚举，无法表达「按主席意志计票」。
3. **可版本化**：指纹变化 = 语义变化，历史会议仍能用当时的规则重算。
4. **制度边界**：`active` 必须由用户批准。工程实现者不得通过「把规则标记为 active」来替用户决定制度。

## 本阶段硬约束

以下能力声明为 true 即拒绝：

```text
allowProxyVoting, allowSecretBallot, allowVoteChange,
chairExtraVote, roleWeightedVoting
```

`maxVotesPerMembership` 必须为 1，`maxVoteOpeningsPerProposal` 必须为 1。

## 代价

- 无法表达复杂制度（如「三分之二 + 主席同意」）。若将来需要，必须先扩展枚举并升级 catalog 版本。
- 每个新规则都要写代码，不能靠配置热更新。

## 替代方案

| 方案 | 否决理由 |
|---|---|
| Rego / CEL 表达式 | 把「谁赢」变成「谁能写对表达式」 |
| 数据库存规则 JSON 无 schema | 无法拒绝未知字段，绕过面大 |
| 硬编码单一规则 | 无法版本化，无法测试多种制度 |

## 验证

- `GR2`：active 一律拒绝。
- `GR3`：未知字段拒绝。
- `GR4`：5 种禁用投票方式全拒。
- `GR7`：指纹稳定且不含 description。
- `GR9`：重复注册不可覆盖。
- `poc05` 演示 [3] 明确打印「规则状态 candidate（不是 active）」。

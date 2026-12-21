# ADR-013：治理命令统一走 Governance Policy Gate，权限来自 Mandate

- 状态：已实施（POC-05）
- 日期：2026-12-21
- 范围：技术决策

## 背景

治理命令（开会、提案、投票、批准纪要）看起来像「程序性操作」，直觉上可以让主席或秘书直接做。但「谁有程序权」如果靠职务名称判断，就无法审计也无法差异化。

## 决策

**所有治理命令统一走 `Governance Policy Gate`，权限只来自 Mandate。**

门禁逐项检查：

1. 必须用**本 Committee 实例绑定的** Authenticator 校验 ActorContext。
2. 动作必须属于 `governance` 域。
3. `committeeId` **必填**（缺失即拒绝）。
4. 委员会必须存在且 `active`。
5. 复用 `evaluateOrganizationPolicy` 做授权评估。
6. 再显式核对命中 Mandate 的 `committee_id` 精确匹配。

## 理由

1. **与 POC-03 一致**：ADR-001 已确立「Role 不是权限，Mandate 才是」。治理权不例外。
2. **可差异化**：同一「会议主席」职务在不同委员会可以有不同权限，只有 Mandate 能表达。
3. **可撤销**：撤销 Mandate 立即失效，不需要改职务。
4. **Committee Scope 必须精确**：不能因为主体在委员会 A 有 `governance.proposal.submit`，就在委员会 B 也有。

## 明确拒绝的写法

```js
// 错：靠名字放行
if (role.name === 'chair') allowApprove();

// 错：靠 scope 标签放行
if (role.scope === 'leadership') allowVote();

// 错：缺失 committeeId 时跳过检查
if (!committeeId) return allow();
```

## 代价

- 每个治理参与者都要额外签一条治理 Mandate。
- 测试需要显式构造授权，比「给个主席头衔」麻烦。

## 验证

- `GA3`：无治理授权被拒。
- `GA5`：跨委员会被拒。
- `GA6`：查询缺 committeeId 被拒。
- `GA8`：有「会议主席」leadership 职务但无 Mandate → 仍被拒。
- `poc05` 演示 [11] 第 3 步展示同一场景。

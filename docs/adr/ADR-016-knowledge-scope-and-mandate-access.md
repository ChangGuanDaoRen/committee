# ADR-016：知识访问 = Mandate AND 归属，RoleAssignment 不代替 Mandate

- 状态：已实施（POC-06）
- 日期：2026-12-21
- 范围：技术决策

## 背景

六类知识空间归属不同。直觉上可以「同委员会即可见」或「有职务即可见」。

## 决策

**知识访问是五项 AND：**

```text
Trusted ActorContext
  && Knowledge Action Mandate
  && ResourceScope Match
  && Classification Match
  && Owner / Committee / Role Scope Match
  && Source Authorization（引用类）
```

**RoleAssignment 只作附加资格约束，不代替 Mandate。**

## 理由

1. 与 ADR-001/013 一致：权限只来自 Mandate，不来自职务名称。
2. 同委员会不等于有权限：委员会可能有敏感内部资料只对特定 Mandate 开放。
3. RoleAssignment 可撤销：撤销后立即失去 role_memory 访问（KN5）。
4. 分类是敏感度而非访问权：`confidential` 不自动拒绝，`public` 不自动允许。

## 明确拒绝

```js
if (principal.kind === 'user-root') return allow();   // Root 绕过
if (sameCommittee) return allow();                     // 同委员会即全可见
if (role.name === 'chair') return allow();             // 靠名字
```

## 代价

- 每个知识参与者都要签 Knowledge Mandate。
- 演示与测试需要显式构造授权（不能靠「给个头衔」）。

## 验证

- `KN2`：他人不可读 personal_private
- `KN5`：role_memory 需 active RoleAssignment，撤销后拒绝
- `KN16`：无知识授权拒绝
- `KN17`：撤销 Mandate 立即失效
- `UI15`：跨主体搜索不泄漏

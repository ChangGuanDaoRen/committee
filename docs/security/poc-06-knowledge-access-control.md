# 知识访问控制（POC-06）

> 状态：技术边界说明

---

## 1. 授权模型

知识访问是**五项 AND**：

```text
1. Trusted ActorContext（本实例认证器签发）
2. Knowledge Action Mandate（knowledge.item.read 等）
3. ResourceScope Match（Mandate 的 resourceScope 覆盖请求）
4. Classification Match（数据域匹配）
5. Owner / Committee / Role Scope Match（对象归属）
   + Source Authorization（引用类，需重新校验源对象）
```

任一失败即拒绝。

---

## 2. 六类空间的归属规则

| Space | 谁可以读 | 谁可以写 |
|---|---|---|
| `personal_private` | 只有 owner | 只有 owner |
| `member_memory` | 只有 owner | 只有 owner |
| `role_memory` | 该职务 active RoleAssignment 的持有人 | 同左 |
| `committee_knowledge` | 该委员会有效成员 | 同左 |
| `official_archive` | 成员 + 源对象可读 | 同左 |
| `execution_trace` | 成员 + 源对象可读 | 同左 |

**RoleAssignment 只作附加资格，不代替 Mandate。**

---

## 3. 明确拒绝的做法

```js
// 错：Root 绕过一切
if (principal.kind === 'user-root') return allow();

// 错：同委员会即全可见
if (sameCommittee) return allow();

// 错：靠职务名放行
if (role.name === 'chair') return allow();

// 错：搜索返回全库
return allItems.filter(byKeyword);
```

---

## 4. 搜索的权限过滤

`searchKnowledge` 逐项调用 `checkScopeAccess`：

- 未授权项**不进入结果**
- 未授权项**不计入总数**
- 返回 `{ results, returned, truncated }`，无全库 `total`

这防止「通过结果数量推断隐藏内容存在」。

---

## 5. 引用类的二次校验

`official_archive` / `execution_trace` 只存 `sourceRef` 与 `sourceHash`。

读取时必须：

1. 解析 `sourceType`（`org:decision` 等）
2. 在 Org 快照里查找源对象
3. 校验源对象属于同一委员会
4. 校验源 Hash 未变

**不能因为「它被放进档案」就提升源对象的可读性。**

---

## 6. 撤销与过期

| 事件 | 效果 |
|---|---|
| 撤销 Knowledge Mandate | 立即失去所有知识访问 |
| 撤销 RoleAssignment | 立即失去对应 role_memory 访问 |
| 撤销 Membership | 立即失去该委员会所有知识访问 |
| 归档委员会 | 相关访问失效 |
| 归档知识项 | 只读（历史版本仍可读），不能追加版本 |

---

## 7. 数据隔离

| 项 | 隔离方式 |
|---|---|
| Knowledge 与 Org | 独立数据库，Knowledge 不写 Org |
| Knowledge 与 Runtime | 独立数据库，只存引用 |
| Knowledge 与 Tool Journal | 独立数据库，只存引用 |
| Blob 与元数据 | 内容寻址 + Hash 校验 |

---

## 8. 剩余风险

1. **进程内任意代码执行**：可绕过 Policy Gate 直接调用 `knowledgeStore`。
2. **无静态加密**：Blob 明文可读。
3. **分类是标签不是加密**：`confidential` 不改变存储形式。
4. **引用校验依赖 Org 投影**：Org 投影损坏会导致引用校验失败（fail-closed）。
5. **无审计日志查询接口**：本阶段未暴露「谁在何时读了什么」的查询 API（内部有事件记录）。

---

## 9. 使用建议

1. **不要**把真实密码、API Key、私钥存入知识库。
2. **不要**指望 `confidential` 分类提供加密保护。
3. **可以**用它管理个人笔记、职务交接、委员会资料。
4. 需要真实敏感数据时，必须先补静态加密与密钥管理。

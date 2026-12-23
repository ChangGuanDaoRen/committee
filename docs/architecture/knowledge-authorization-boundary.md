# 架构：Knowledge 授权边界（POC-11.1）

> 最后核实：2026-12-23

## 规则（ADR-067）

对 **来源作用域动作**（`knowledge.source.read` / `document.read` /
`document.create` / `document.append` / `change.propose` / `change.apply` /
`audit.read`）：

1. 必须命中**至少一条**显式声明非空 `resourceScope.sourceIds` 的 Mandate。
2. 若请求带 `sourceId`，该来源必须在某条命中 Mandate 的 `sourceIds` 里。
3. 空/未声明 `sourceIds` **不算授权**（不再等于「不限」）。
4. `projectIds` 是额外约束，**不能**替代 `sourceIds`。

## 影响面

- `knowledgeSources.listSources` 只列出显式授权的来源；没有来源授权直接拒绝。
- `knowledgeSources.*` 所有带 `sourceId` 的方法都被强制。
- `knowledgeGraph.*` 只从显式授权来源建图。
- `workPackages.create` 校验 `allowedSourceIds` 每项都被 Mandate 覆盖。
- 外部仓库引用（external_repository）也要显式 sourceIds。

## 不变的规则

- 六类 Knowledge Item（`knowledge.item.*`）不受此限制（不吃 sourceIds）。
- 委派子集校验包含 sourceIds / projectIds（不扩权）。
- 角色/项目归属不赋权。
- 缓存不绕过门禁（门禁在进服务前）。

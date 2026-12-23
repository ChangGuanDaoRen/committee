# 架构：Knowledge WorkPackage（POC-11）

> 最后核实：2026-12-23
> 实现：`src/knowledge/work/work-store.mjs`、`work-service.mjs`

## 1. 为什么与 Run 分离

| 对象 | 含义 |
|---|---|
| WorkPackage | 项目任务 + 知识上下文 + 成果与提案的追溯壳 |
| Run | 一次 Agent 执行的生命周期（Runtime 管理） |
| Artifact | 执行产物 |
| Proposal | 待审知识修改 |
| Decision | 正式治理事实 |

一个 WorkPackage 可以关联多个 Run / Artifact / Proposal；任务完成 ≠ Run 完成。

## 2. 状态机（严格转移表）

```
draft ──▶ ready ──▶ running ──▶ review_required ──▶ completed
  │         │         │  │             │
  │         │         │  └▶ blocked ──▶ ready / failed / cancelled
  │         │         └▶ failed / cancelled
  │         └▶ cancelled / failed
  └▶ cancelled
```

`completed` / `cancelled` 为终态。不在表内的转移一律 `WORK_INVALID_TRANSITION`。

## 3. Context Manifest（不可变）

```
{ manifestId, workId, projectId, sources: [{sourceId, relativePath, contentHash, title}],
  queries, createdAt, manifestHash }
```

- 每条装入前校验 `sourceId` 在 `allowedSourceIds` 内
- 只存引用与 Hash，**不存正文**
- 生成新清单 = 新 manifestId（旧清单保留）；`prepare` 前必须有清单
- 文档被外部改动后，清单里的 contentHash 与当前内容不一致 → 可判定引用过期

## 4. 完成条件

`submitForReview`：所有关联 Run 必须终态；**任何 `outcome_unknown` 都拒绝**
（不确定的执行不能算完成）。
`complete`：先校验状态转移合法，再要求至少一个 artifact 或 proposal。

## 5. 存储与备份

独立 `work-package.db`（事件表只追加 + 投影），已纳入统一备份（store 名 `work`）。
不保存 Vault 正文、绝对路径或凭据。

## 6. 权限

`knowledge.work.read / create / manage` 三个动作，全部经 Knowledge Policy Gate。
**项目归属不是执行授权**：属于同一项目不代表可以读写其来源。

# 架构：Knowledge Graph（POC-11）

> 最后核实：2026-12-23
> 实现：`src/knowledge/graph/knowledge-graph.mjs`

## 1. 定位

把 Obsidian CLI 已给出的 `links` / `backlinks` / `unresolved` / `orphans` 结果，
组织成可查询的**轻量元数据图**。不重建 Obsidian 的链接解析引擎。

## 2. 节点与边

- 节点 ID：`sourceId + relativePath`（**不是标题** —— 同名文件在不同目录/Vault 必须可区分）
- 边：`resolved` / `unresolved` / `ambiguous`（多个候选 → 歧义，不猜）
- 别名（aliases）参与名称解析
- 派生关系（同项目 / 同标签）标记 `derived: true` 与 `derived_relationship`

## 3. 存储

**内存、可重建、可哈希（graphHash）**；不持久化 Vault 正文。
图谱重建后同一输入得到同一 hash。

## 4. 权限与统计

图谱**只从当前主体可见的来源构建**：
先判定可见来源 → 再建图 → 再算统计。
因此 `nodeCount / orphanCount / unresolvedCount` 不会泄漏无权文档数量。

## 5. 查询接口

`knowledgeGraph.{overview, rebuild, node, neighborhood, related, project,
orphans, unresolved, ambiguous, mostReferenced, crossProject}`，
全部经 Knowledge Policy Gate；点名无权来源时显式拒绝（AUTH_POLICY_DENIED）。

## 6. 限制

- 节点数量上限 200/来源（避免一次拉爆 CLI）。
- 不持久化；每次重建是 O(docs) 次 CLI 调用（由调度器缓存缓解）。
- 图谱中的派生关系是**推断**，不是事实。

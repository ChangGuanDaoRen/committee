# 架构：项目知识索引

> 最后核实：2026-12-23

## 1. 目标

让「项目」成为跨 Vault 的知识入口，而不是把项目文档复制到同一个 Vault。

## 2. 项目主页

推荐在 Vault 内维护 `03-Projects/<Project>.md`，包含：

- 项目标识与简介
- 关联来源（由 Project Registry 记录，不依赖笔记正文）
- 主要文档、研究笔记
- 相关委员会、技术决策
- 最近更新时间

项目主页由 Agent 生成时只能：

- 写到 `98-Agent-Drafts/`
- 或走提案流程修改已有主页

**不得在未经允许时覆盖用户已有主页。**

## 3. 索引的权威关系

| 事实 | 权威 |
|---|---|
| 项目与来源的关联 | Project Registry（本机配置） |
| 项目主页正文 | Obsidian Vault（经 CLI） |
| 组织/委员会/成员 | Org Store |
| 会议/表决/决议 | Governance Store |

项目主页里写「本项目由某委员会批准」不产生任何正式治理事实；
必须能在 Governance Store 找到对应 Decision。

## 4. 索引与缓存

可缓存的轻量元数据：`sourceId` / `path` / `title` / `tags` / `properties` / `contentHash` / `modifiedAt` / `projectId` / `indexedAt`。

缓存必须可重建，且**不得作为写入依据**：应用提案前必须重新读取并比对 Hash。

## 5. 整理能力（只发现、不自动改）

可复用基础能力：

- 找出无标签笔记
- 识别重复标题
- 识别重复内容（按 Hash）
- 发现孤立笔记 / 死胡同 / 未解析链接
- 建议双向链接
- 建议项目归属
- 发现可能过期的项目说明
- 生成项目索引草稿

默认只允许「发现」与「提出」。所有产出进入 Agent Drafts，不自动改写正式文档。

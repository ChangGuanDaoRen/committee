# 架构：Knowledge Graph 完整性与 partial 状态（POC-11.1）

> 最后核实：2026-12-23

`overview().completeness`：

```js
{ complete: boolean, truncatedSources: [], failedSources: [], failedDocuments, note }
```

- 每来源最多 200 个文档；超过即 `truncatedSources` 记录并 `complete=false`。
- 来源读取失败 → `failedSources`；单文档读取失败 → `failedDocuments`。
- 只要任一项发生，图谱就是 **partial**，不用「完整」描述它。
- 权限过滤在建图之前：partial 状态只反映**可见来源**的情况，不泄漏无权来源的存在。

## 限制

- 无官方增量能力（CLI 没有），不做假增量。
- 截断是全量节点的截断（按列表顺序），不是分页游标。
- 大库场景建议：缩小来源范围、或分项目查询。

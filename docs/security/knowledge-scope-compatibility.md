# 知识来源作用域兼容性说明（POC-11.1）

> 最后核实：2026-12-23

POC-11 之前签发的 Mandate 若只有知识 action 而没有 `sourceIds`，在 POC-11.1 下**不再**
获得知识来源访问。这是有意的收紧（安全优先）。

## 迁移方式

为需要访问知识的主体重新签发一条带显式 `sourceIds` 的 Mandate：

```js
c.commands.issueMandate(rootCtx, {
  granteePrincipalId, committeeId, membershipId,
  actions: ['knowledge.source.read', 'knowledge.document.read', ...],
  resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
                   sourceIds: ['vault-a'] },
  ...
});
```

## 不受影响

- `knowledge.item.*`（Committee 自己的知识项）
- 组织/授权/治理/运行/工具域动作
- 已带 `sourceIds` 的 Mandate（行为不变）

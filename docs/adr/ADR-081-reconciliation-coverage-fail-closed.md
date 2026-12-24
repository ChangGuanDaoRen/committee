# ADR-081：WorkPackage 对账必须报告覆盖度并 fail-closed

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

对账结果必须包含：

```js
coverage: { overall: 'complete'|'partial'|'unavailable', checks: {...} }
```

`ok` 只有在「无错误」且「覆盖度 complete」时才为 true。
缺少 `runStore` / `knowledgeStore` / `artifactLookup` 但存在对应链接时，
报告 `verification_unavailable`，不得视为「正常」。

## 理由

「没检查」不等于「没问题」。POC-11.1 的 `continue` 会让缺依赖的扫描返回绿色。

## 后果

- API / CLI / Operations Center 必须展示 coverage。
- `WorkReconciliationObserved` 事件记录 coverage，不能只记 errorCount。
- 事件写入失败返回 `recorded: false`。

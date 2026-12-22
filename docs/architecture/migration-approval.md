# 架构：迁移审批（POC-08）

## 1. 流程

```
inventorySource()        只读扫描（metadata-only）
  ↓
buildMigrationPlan()     dry-run 计划（POC-06）
  ↓
buildMigrationManifest() 不可变 Manifest + SHA-256 指纹
  ↓
createApproval()         绑定指纹 + 逐条选择 + revision + 规则版本
  ↓
assertApprovalValid()    每次执行前重新校验
  ↓
Import Executor
  ├─ production → 永远抛 MIGRATION_IMPORT_LOCKED
  └─ test       → 只写 allowedRoot 内
```

## 2. 指纹设计

### 条目指纹

```js
sha256(canonicalJson({
  sourceAlias, sourceRelativePath, sourceType, sourceCategory,
  sourceSize, sourceHash, proposedKnowledgeKind,
  proposedClassification, destination,
}))
```

### Manifest 指纹

```js
sha256(canonicalJson({
  manifestVersion, sourceAlias, ruleVersion, scanSnapshot,
  entries: [{ fingerprint, status }],
}))
```

**为什么不含审批状态**：审批动作本身会改变状态，若状态进指纹，审批后指纹变化 → 审批立刻失效 → 死循环。

**为什么条目指纹含 destination**：防止「审批后偷改目标」。

## 3. 审批失效条件

| 变化 | 检测 |
|---|---|
| Manifest 内容变化 | `manifestFingerprint !== approval.manifestFingerprint` |
| 规则版本变化 | `approval.ruleVersion !== manifest.ruleVersion` |
| 组织 revision 变化 | `approval.orgRevision !== currentOrgRevision` |
| 条目路径变化 | 逐条比对 `sourceRelativePath` |
| 条目目标变化 | 逐条比对 `destination` |
| 条目分类变化 | 逐条比对 `proposedClassification` |
| 条目被移除 | 指纹在 Manifest 中找不到 |

任一不匹配抛 `MIGRATION_APPROVAL_STALE`。

## 4. Executor 边界

| 类型 | 写入 | 读取 | 状态 |
|---|---|---|---|
| production | 禁止 | 禁止 | **永久锁定** |
| test | 只在 `allowedRoot` 内 | 调用方指定 `sourceRoot` | 可用 |

路径穿越检测：`path.resolve(target)` 必须以 `allowedRoot + sep` 开头。

## 5. 未实现

| 项 | 状态 |
|---|---|
| 真实数据导入 | **未实现**（永久锁定） |
| 源内容 Hash 计算 | 未实现（需先审批允许读内容） |
| 逐条人工确认 UI | 未实现 |
| 导入后验证 | 未实现 |

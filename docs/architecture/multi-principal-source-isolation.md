# 架构：多主体来源隔离（POC-11）

> 最后核实：2026-12-23

## 1. 作用域模型

`Mandate.resourceScope` 在 POC-11 增加两个可选维度：

```js
resourceScope: {
  resourceTypes: [...], resourceIds: [...], dataDomains: [...],
  sourceIds: ['vault-a'],        // 空/未声明 = 不限制
  projectIds: ['proj-a'],        // 空/未声明 = 不限制
}
```

- 校验：`domain/events.mjs` 与 `governance-events.mjs` 的字段白名单
- **委派不扩权**：`assertDelegationNarrowing` 把 sourceIds / projectIds 纳入子集校验
- 强制点在 `Knowledge Policy Gate`：命中的 Mandate 中至少有一条覆盖请求来源/项目

## 2. 覆盖范围

| 能力 | 隔离依据 |
|---|---|
| 来源读取 / 搜索 / 链接 | committee + membership + Mandate + sourceIds |
| 写入（草稿/追加/提案） | 同上 + 来源 accessMode/capabilities + 目录白名单 |
| 图谱 | 只从可见来源构建（先过滤再统计） |
| WorkPackage | 专业 committeeId 门禁；上下文来源必须在该工单 allowedSourceIds 内 |

## 3. 不变量

- 撤销 Mandate / 撤销 Membership → 立即失效
- Mandate 过期 → 失效（需要重新签发上下文后仍被拒）
- 角色名称（含「主席」）不自动赋权
- 项目关联不自动赋权
- 搜索/图谱/孤立数统计不泄漏无权文档数量

## 4. 验证

`tests/knowledge/multi-principal-isolation.test.mjs`（15 项，MP1–MP15）：
2 个合成委员会、多个合成主体（alice / bob / carol / dave / outsider）、2 个合成 Vault。

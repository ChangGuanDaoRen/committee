# ADR-067：Knowledge Policy Gate 要求显式 Source Scope

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

来源作用域的知识动作必须命中至少一条**显式非空** `resourceScope.sourceIds` 的 Mandate，
且覆盖请求的 sourceId。空/未声明 sourceIds **不再等于不限**。`projectIds` 不能替代。

## 背景

POC-11 把 `sourceIds` 设计成「可选；空 = 不限」。但这会让一个为别的目的签发、
恰好带有 knowledge action 且没有 sourceIds 的历史 Mandate 意外获得全部 Vault 访问权。
这是权限继承漏洞，而不是便利。

## 后果

- 需要访问知识来源的主体必须显式签发带 sourceIds 的 Mandate。
- 迁移说明见 `docs/security/knowledge-scope-compatibility.md`。
- `knowledge.item.*`（Committee 自有知识项）不受影响。

# ADR-125：Parent-owned Agent Context Resolution

## 状态
Accepted（POC-12.4）

## 决策
Agent Launch Context 只能由 Parent 的 `AgentContextResolver` 生成：
- Principal / Membership / Committee 来自 Run 投影与 Organization Snapshot；
- Mandate / Policy 来自 Organization Policy Gate；
- Allowed Sources 来自 WorkPackage Context Manifest + Knowledge Policy Gate；
- 来源正文由 Knowledge Source Service 重新读取并重算 Hash；
- Allowed Tools 由 Parent Tool Catalog + Organization Policy 计算；
- Engine Build Hash 由 `computeEngineBundle()` 生成；
- 调用者传入的 `metadata.agentContext` 一律不作为可信来源。

任何来源无法读取、Hash 不匹配、WorkPackage/Run Committee 不一致、Membership/Mandate 失效时 fail-closed，不生成 Worker Context。

## 后果
Worker 只持有 Parent 生成的只读快照；Worker 自报身份/权限不会被采纳。

# ADR-083：Vault / 项目元数据列表必须按来源授权过滤

- 状态：已实施（POC-11.2）
- 日期：2026-12-24

## 决策

- `knowledgeSources.listVaults` 只返回被授权来源对应的 Vault 名称。
- `listProjects` 只返回与被授权来源有交集的项；`getProject` 对无权项目拒绝。
- `searchProjectDocuments` 只搜索调用方显式授权的来源（未传 = 无授权）。

## 理由

POC-11.1 的 `listVaults` 会返回 CLI 里所有 Vault 名称，`listProjects` 会返回所有项目，
`searchProjectDocuments` 会搜索项目全部来源——即使主体只被授权其中一个。
这是元数据泄漏与跨来源读取。

## 后果

- 服务层 `searchProjectDocuments` 新增 `allowedSourceIds` 必传（fail-closed）。
- 直接调用服务层的代码必须显式传入授权集合。

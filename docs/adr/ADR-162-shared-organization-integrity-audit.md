# ADR-162：组织关系完整性审计单一模块与 fail-closed 依赖

## 状态
Accepted（POC-13.1）

## 决策
- 将 `createOrganizationIntegrity` 的关系检查抽为 `src/governance/organization-integrity.mjs` 的 `auditOrganizationRelations`，供 `organizationModel.integrity`、`auditGovernance` 与 `runIntegrityAudit` 共用。
- `auditGovernance` 扩展覆盖 Agenda/AgendaItem/Resolution/Meeting 议程绑定/Minutes 组织关联/Mandate.basisResolutionId/WorkPackage 组织引用/Independent Review 绑定。
- 公开 `organizationModel.integrity` 只允许范围审计（必须显式 `committeeId`），范围外异常不泄露；全局审计仅由维护者通道 `queries.integrityAudit()` 使用。
- Work Store 或 Review/Evidence 依赖读取失败返回 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE`，`ok=false`，不得静默跳过。

## 理由
POC-13 的两套审计口径不一致，范围审计会漏报本委员会内的议程跨委员会篡改，且 Work Store 读取失败可能被当成无错误。统一模块 + fail-closed 消除口径漂移。

## POC-13.2 修订
- `auditOrg` 与 `auditGovernance` 统一委托 `src/governance/organization-integrity.mjs`；Work Store 缺失/读取异常与日期损坏 Mandate 一律 fail-closed，范围孤儿输出 `*_UNRESOLVED_SCOPE`（ADR-164）。

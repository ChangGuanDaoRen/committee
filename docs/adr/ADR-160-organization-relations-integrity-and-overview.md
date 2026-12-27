# ADR-160：Cross-Domain Organization Relations, Overview and Read-Only Integrity Audit

## 状态
Accepted（POC-13）

## 决策
- 组织关系以既有 Org Event Store 与 Work Store 为事实源，跨 Store 引用（WorkPackage → Resolution / AgendaItem / Mandate）采用显式校验而非假定的跨 Store 单一 ACID 事务：写入前校验归属、状态、有效期与会议一致，否则 fail-closed。
- `queries.organization.committeeOverview` 提供统一只读领域视图（成员与历史、职务、主席、Mandate、会议、议程、提案、表决、决策、决议、纪要、工作包与 `relationshipSummary`），按 `organization.committee.read` 授权。
- `organizationModel.integrity` 提供只读关系完整性审计：委员会父子无环、Membership/Principal、Role 语义键唯一、Agenda/AgendaItem/Resolution 归属与 Hash、Meeting 议程绑定、Minutes 关联、WorkPackage 组织引用与 Review 绑定；不修复、不删除；范围审计不泄露范围外异常。

## 理由
组织模型实体化后，关系断裂、Hash 不一致与跨委员会引用错误必须可检测且可审计，同时不引入新的事实源或静默修复。

## POC-13.1 修订
- 关系完整性检查统一由 `src/governance/organization-integrity.mjs` 提供；公开 API 仅范围审计（`committeeId` 必填），全局审计仅维护者通道；Work Store 依赖失败 fail-closed（ADR-162）。

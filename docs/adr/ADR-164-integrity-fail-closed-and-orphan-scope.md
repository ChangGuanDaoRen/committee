# ADR-164：完整性审计依赖/日期 fail-closed 与范围孤儿语义

## 状态
Accepted（POC-13.2）

## 决策
- `hasActiveReviewMandate` 要求 `valid_from`/`expires_at` 存在且 `Date.parse` 为有限值；`validFrom > nowMs`、`expiresAt <= nowMs`、`actions_json` 解析失败/非数组/缺少 `knowledge.work.review` 一律返回 false；同步收紧 `assertMandateChainValid` 的日期损坏 fail-closed，使审计判定与 `workService.complete()` 判定一致。
- `auditOrganizationRelations`、`runIntegrityAudit`、`auditWork`、`organizationModel.integrity` 在 `includeWork` 时遇到 Work Store 缺失、不可读、返回非数组或 Review/Evidence 依赖读取失败，一律输出 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE`（error，`ok=false`），不得静默跳过。
- `restore-applier`：未传 `auditIntegrity` 时不得写 `ok=true`，步骤与返回值明确 `auditSkipped=true` / `auditStatus='unknown'`；审计未明确 `ok===true` 时阻止进入正式使用；生产恢复审计钩子接入 `runIntegrityAudit` 所需全部 Store 并前置校验 `workStore`。
- 范围审计遇到无法确定归属的孤儿对象（如 AgendaItem 指向不存在 Agenda、RoleAssignment/Ballot 两端引用均缺失）不得静默略过，输出 `*_UNRESOLVED_SCOPE` error，details 仅含本范围可用标识，不泄露其他委员会 ID 或详情。
- `auditOrg`/`auditGovernance` 统一委托共享模块；恢复 POC-13 对 Membership→Principal/Committee、RoleAssignment→Membership/RoleDefinition 及同委员会、RoleDefinition.semantic_key 委员会内唯一（历史 null 不参与冲突）、Ballot→Vote/Membership 的覆盖。

## 理由
POC-13.1 存在日期损坏 Mandate 被放行、Work Store 缺失可能被静默跳过、范围孤儿被略过、恢复可跳过审计却写“通过”等审计可靠性问题；fail-closed 是正式恢复与独立复核前置条件。

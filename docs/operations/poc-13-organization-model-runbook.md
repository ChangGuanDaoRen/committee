# POC-13 运行手册

## 1. 议程（Agenda / AgendaItem）
- `governance.createAgenda(actorContext, { meetingId })` 只能在 `scheduled` 会议创建初始议程（draft）。
- `addAgendaItem` / `reorderAgendaItems` 仅作用于 draft 且会议处于 `scheduled` 或 `open`；`itemType` 仅限 `report | discussion | deliberation | vote`。
- `freezeAgenda` 冻结 draft 并写入 `contentHash`；会议 `openMeeting` 时自动冻结最新 draft（或校验已冻结 Hash 一致），并把 `agendaId` / `agendaContentHash` 绑定到 `MeetingOpened`。
- 会议开启后旧议程不可改；需要补充时 `amendAgenda(actorContext, { meetingId, supersedesAgendaId })` 生成新 revision（复制条目，`supersedesAgendaId` 可追溯）。
- 历史无议程会议：`getAgendaView` 返回 `legacyNoAgenda=true`。

## 2. 正式决议（Resolution）
- 只有 `adopted` Decision 可签发：`governance.issueResolution(actorContext, { decisionId, title, body, agendaItemId? })`。
- 同一 Decision 只允许一份有效 Resolution；更正用 `supersedesResolutionId` 生成新版本（旧版置 `superseded`）；`supersedeResolution` 单独置失效。
- 签发不自动产生 Mandate；需要授权时另行 `commands.issueMandate`，可带 `basisResolutionId`。

## 3. 授权（Mandate）
- `basisResolutionId` 必须存在且 `issued`、同委员会，并与 `basisDecisionId` 一致；不一致直接 `AUTH_MANDATE_INVALID_FIELDS`。
- Chair 只是职务身份；没有 Mandate 的 Chair 无法执行治理动作。

## 3.1 读写动作分离（POC-13.1）
- 写：`governance.agenda.create` / `governance.agenda.edit` / `governance.agenda.freeze` / `governance.agenda.amend` / `governance.resolution.issue` / `governance.resolution.supersede`。
- 读：`governance.meeting.read` / `governance.decision.read` / `governance.minutes.read`。
- 仅持读动作的 Mandate 不能执行上述任何写操作；领域服务入口要求可信 ActorContext，不接受输入自报 `actorRef`。

## 4. 会议纪要（Minutes）
- `draftMinutes` 可带 `agendaId`、`agendaItemIds`、`proposalIds`、`resolutionIds`，必须同会议同委员会；跨会议/跨委员会引用拒绝（`GOVERNANCE_MINUTES_REFERENCE_INVALID`）。

## 5. 工作包组织引用
- `workPackages.create` 可带 `resolutionId`、`agendaItemId`、`mandateId`：必须属于当前委员会；Resolution 必须 `issued`；Mandate 必须 `active` 且有效期内；Resolution 与 AgendaItem 同会议；Mandate 的来源 Resolution 若存在必须一致。

## 6. 只读视图与审计
- `queries.organization.committeeOverview(actorContext, { committeeId })` 需要 `organization.committee.read`；返回成员与历史、职务、主席、Mandate、会议、议程、提案、表决、决策、决议、纪要、工作包与 `relationshipSummary`。
- `organizationModel.integrity(actorContext, { committeeId })` 只读审计，不修复、不删除；公开 API 仅允许范围审计，必须显式传 `committeeId`，不返回范围外详情；内部审计由 `queries.integrityAudit()`（维护者通道）执行全局检查。

## 7. 数据迁移
- Org Store schema 5→6、Work Store 6→7 自动迁移补列；历史行保持 `null` / 空数组，不伪造历史关联。
- 投影重建后应与快照一致；Hash 不一致会在 `integrity` 中报 `*_CONTENT_HASH_MISMATCH`。

## 5. POC-13.2 fail-closed 判据
- 日期损坏或过期 Mandate 不得用于 Review 完成或恢复审计；审计与 `complete()` 结论一致。
- `organizationModel.integrity` 在 Work Store 缺失时返回 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE`（`ok=false`）；范围孤儿报 `*_UNRESOLVED_SCOPE`，不泄露范围外详情。
- `createRestoreApplier` 未传 `auditIntegrity` 时结果标 `auditSkipped=true / auditStatus='unknown'`；生产恢复审计钩子通过 `c.__internal.createRestoreApplier` 接入全部 Store 并前置校验 `workStore`。

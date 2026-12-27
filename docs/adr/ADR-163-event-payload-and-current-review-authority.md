# ADR-163：POC-13 事件 payload 收紧与完成复核当前授权校验

## 状态
Accepted（POC-13.1）

## 决策
- `AgendaCreated`/`AgendaFrozen`/`AgendaAmended`/`ResolutionIssued` 的 `contentHash` 用 `requireSha256`；`revision`/`version`/`sequence` 用正整数；删除 Agenda `amended` 状态；`amendAgenda` 批量事件带 `expectedRevision` 且只接受最新冻结版本；移除 `createOrganizationModelService` 未用 `now` 参数。
- `workService.complete()` 增加 `authorizeReviewCurrent` 回调，复核人当前 `knowledge.work.review` 授权（active/未过期/同委员会/动作覆盖）失效时拒绝完成；审计同步检出失效 Review。

## 理由
弱 payload 校验让畸形内容可进入 Org Event Store；旧 Review 在 Mandate/Membership 被撤销后仍可完成 WorkPackage，破坏 Independent Review 的授权连续性。

# ADR-158：Versioned Agenda Freeze Bound to Meeting Open

## 状态
Accepted（POC-13）

## 决策
Agenda / AgendaItem 作为正式组织实体写入 Org Event Store 单流（`AgendaCreated`、`AgendaItemAdded`、`AgendaItemReordered`、`AgendaFrozen`、`AgendaAmended`），不新建第二套事实源：
- 议程按 `(meeting_id, revision)` 唯一，状态 `draft → frozen`，更正版本 `superseded`；`contentHash` 覆盖条目 ID、序号、标题、说明、类型与提案引用，并按序号排序后计算。
- 会议 `openMeeting` 时自动冻结最新 draft，或校验已冻结议程 Hash 一致，并把 `agendaId` + `agendaContentHash` 写入 `MeetingOpened`；开启后旧议程不可改，只能 `amendAgenda` 追加新版本。
- 历史无议程会议保持 `agendaId=null`，`getAgendaView` 显式返回 `legacyNoAgenda=true`，不补造历史议程。

## 理由
与选举人冻结同一机制：会议开启后议程不可静默变动，否则议事过程、表决与纪要无法与开启时的议程对应。版本化补充而非原地修改，保留完整历史。

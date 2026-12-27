# ADR-161：Agenda / Resolution 读写动作分离与可信 ActorContext

## 状态
Accepted（POC-13.1）

## 决策
- 在 ACTION_CATALOG 新增 `governance.agenda.create/edit/freeze/amend` 与 `governance.resolution.issue/supersede` 六个写动作，版本提升到 `poc-13-action-catalog-v4`。
- `src/index.mjs` 所有 Agenda/Resolution 门面写方法改用新写动作；读方法继续使用 read 动作。
- `createOrganizationModelService` 接受 `assertActorContext`，每个写方法入口先校验可信 ActorContext，事件 `actorRef`/`createdBy` 一律由主体验证结果派生，不接受输入自报字段。

## 理由
POC-13 曾把 Agenda/Resolution 写入挂在 `governance.meeting.read`/`governance.decision.read` 上，导致只读授权可写，且领域服务直接调用可伪造 actorRef。POC-13.1 在不自动给既有 Mandate 扩权的前提下修正。

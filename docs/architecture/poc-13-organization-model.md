# POC-13 / POC-13.1：Committee 组织模型架构

## 1. 范围与事实源

- 组织事实源唯一：`Org Event Store` 单流与投影；不新建第二套组织事实源。
- 工作事实源：`Work Store`（独立 SQLite），与组织 Store 通过显式引用关联，不假定单一 ACID 事务。
- 运行事实源：`Run Store` / `Agent Session Store` / `Tool Journal` / `Usage Ledger`，由 Parent 绑定，不信任 Worker 自报。

## 2. 实体关系

```
Committee (parent_id, 无环)
 ├─ Principal ── Membership ── RoleAssignment ── RoleDefinition(semantic_key)
 │                 │                 └─ Chair = semantic_key='committee.chair'（非独立身份，不自动签发 Mandate）
 │                 └─ Mandate(basis_decision_id, basis_resolution_id) ← 唯一执行权限来源
 ├─ Meeting(agenda_id, agenda_content_hash)
 │   ├─ Agenda(revision, status=draft|frozen, content_hash, supersedes_agenda_id)
 │   │   └─ AgendaItem(sequence, proposal_id)
 │   ├─ Attendance / Proposal / Vote / Ballot / Decision(outcome)
 │   └─ Minutes(agenda_id, agenda_item_ids, proposal_ids, decision_ids, resolution_ids)
 └─ Resolution(decision_id, version, status=issued|superseded, content_hash, supersedes_resolution_id)
       └─ Mandate.basis_resolution_id（显式签发，不自动生成）
             └─ WorkPackage(resolution_id, agenda_item_id, mandate_id)
                   ├─ Run / Artifact / Evidence Snapshot
                   └─ Independent Review(reviewerPrincipalId, membershipId, evidenceSnapshotHash)
```

**核心不变量**

- `Chair ≠ Authority`：Chair 仅是 RoleAssignment；权限只来自有效 Mandate。
- `Decision ≠ Resolution ≠ Mandate`：表决结果、正式文书、显式授权三段分离。
- 层级不隐式继承任何权限；跨委员会引用必须显式校验。
- 不重复创建既有实体（Principal/Membership/Role/Meeting/Decision/Mandate/WorkPackage/Review）。
- 历史数据不补造：旧 Meeting `agenda_id=null`、旧 Role `semantic_key=null`、旧 WorkPackage 组织引用 `null`。

## 3. 事件目录（EVENT_SCHEMA_VERSION 5）

POC-13 新增事件：`AgendaCreated`、`AgendaItemAdded`、`AgendaItemReordered`、`AgendaFrozen`、`AgendaAmended`、`ResolutionIssued`、`ResolutionSuperseded`。

POC-13.1 收紧 payload 校验：`contentHash` 必须为 64 位小写 SHA-256；`revision`/`version`/`sequence` 必须为正整数；Agenda 状态仅 `draft|frozen`（删除 `amended` 状态）；`amendAgenda` 事件批次均带 `expectedRevision`，只接受最新冻结版本。

## 4. Schema 与迁移

- Org DB v5→v6：补 `role_definition.semantic_key`、`mandate.basis_resolution_id`、`meeting.agenda_id/agenda_content_hash`、`minutes` 组织关联列；新建 `org_projection_agenda`、`org_projection_agenda_item`、`org_projection_resolution` 及 issued Decision 唯一索引；迁移后从事件重建投影。
- Work DB v6→v7：补 `work_package.resolution_id/agenda_item_id/mandate_id`，历史工单为 NULL。
- ACTION_CATALOG_VERSION：`poc-13-action-catalog-v4`（POLICY_VERSION 随动）。

## 5. 授权读写分离（POC-13.1）

| 写动作 | 读动作 |
|---|---|
| `governance.agenda.create` / `edit` / `freeze` / `amend` | `governance.meeting.read` / `governance.decision.read` / `governance.minutes.read` |
| `governance.resolution.issue` / `supersede` | 同上 |

`src/index.mjs` 门面与 `organization-model-service.mjs` 双重校验：领域服务入口要求可信 `actorContext` 与 `assertActorContext`，禁止输入自报 `actorRef`；仅持有读动作的 Mandate 不能执行任何写操作。

## 6. 统一完整性审计（POC-13.1）

`src/governance/organization-integrity.mjs` 为单一共享模块，供 `organizationModel.integrity`、`auditGovernance`、`runIntegrityAudit` 复用：

- 覆盖委员会父子环、Proposal/Vote/Decision 引用、Agenda/AgendaItem 归属与 Hash、Meeting 议程绑定、Resolution 内容与唯一 issued、Minutes 组织关联、Mandate.basisResolutionId、WorkPackage 组织引用、Independent Review 绑定与授权有效性。
- 公开 `organizationModel.integrity` 仅允许范围审计（必须显式 `committeeId`），范围审计不报告范围外详情；全局内部审计只由维护者通道 `queries.integrityAudit()` 执行。
- Work Store 等依赖读取失败返回 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE`（`ok=false`），不得静默 `ok=true`。

## 7. 完成复核授权（POC-13.1）

`workService.complete()` 在 Review 存在后再次核验复核人当前 `knowledge.work.review` 授权（active、未过期、委员会匹配、动作覆盖）；撤销 Mandate/Membership 后旧 Review 不能用于新 complete()。

# POC-13.1：组织模型授权、完整性与审计收尾报告

## 1. 分支与提交

- 起点基线：`a5fa655d69b8da81f35066a29e74418002a01eeb`（POC-13 代码完成点 `6eabb42`）
- 分支：`feat/poc-13-1-authorization-and-integrity-closure`
- 最终 HEAD：待填
- 提交清单：待填

## 2. 修复项

### P0-1 治理读写动作分离
- `src/authorization/action-catalog.mjs`：新增 6 个写动作 `governance.agenda.create/edit/freeze/amend`、`governance.resolution.issue/supersede`，`ACTION_CATALOG_VERSION='poc-13-action-catalog-v4'`，`POLICY_VERSION` 随动；既有 Mandate 不自动扩权。
- `src/index.mjs`：Agenda/Resolution 7 个写门面改用新写动作；`createOrganizationModelService` 注入 `assertActorContext: boundAssertContext`。
- `src/governance/organization-model-service.mjs`：所有写方法入口校验可信 ActorContext，事件 `actorRef`/`createdBy` 由主体验证结果派生，禁止输入自报；移除未用 `now` 参数。
- 测试：`tests/governance/organization-model-authorization.test.mjs`（OA1–OA3）、既有 POC-13 测试与 Demo 的 Mandate 动作集更新。

### P0-2 统一完整性审计
- 新增 `src/governance/organization-integrity.mjs`：`auditOrganizationRelations` 单一共享模块；`src/index.mjs` 的 `createOrganizationIntegrity` 与 `src/backup/integrity-auditor.mjs` 的 `auditGovernance` / `runIntegrityAudit` 共用。
- `auditGovernance` 扩展覆盖 Agenda/AgendaItem/Resolution/Meeting 议程绑定/Minutes 组织关联/Mandate.basisResolutionId/WorkPackage 组织引用/Independent Review 绑定；`runIntegrityAudit` 同时纳入 Work 域组织引用。
- Work Store 或 Review/Evidence 依赖读取失败输出 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE`（`ok=false`），不静默 ok=true。
- `organizationModel.integrity` 公开 API 仅允许范围审计（必须显式 `committeeId`），范围审计检测本委员会内议程跨委员会篡改且不泄露范围外详情。
- 修正 `docs/operations/poc-13-organization-model-runbook.md` 与 `docs/poc/poc-13-organization-model.md` 中“全局审计用 {}”表述。

### P0-3 事件 payload 与议程修订收紧
- `src/domain/events.mjs`：`contentHash` 改 `requireSha256`；`revision`/`version`/`sequence` 改正整数；删除 Agenda `'amended'` 状态；`src/persistence/schema.mjs` 同步只留 `draft|frozen`。
- `organization-model-service.mjs`：`amendAgenda` 批量事件均带 `expectedRevision`，只接受最新冻结版本，禁止补旧版本造成分叉。

### P1-4 完成复核当前授权
- `src/knowledge/work/work-service.mjs`：`complete()` 新增 `authorizeReviewCurrent` 回调，核验复核人当前 `knowledge.work.review` 授权（active、未过期、委员会匹配、动作覆盖）；`src/index.mjs` 注入基于当前快照的策略评估。
- 测试：`tests/knowledge/work-review.test.mjs` RV7、`tests/knowledge/work-evidence-finalization.test.mjs` EV13（撤销复核人 Mandate 后旧 Review 不可完成）；完整性审计检出失效 Review（OIC5）。

### P1-5 真实旧库迁移与异常路径测试
- `tests/persistence/poc13-migration.test.mjs` PM1–PM4：v5→v6 旧列/投影表升级与旧数据保留（不补造 semanticKey/Agenda）、迁移中途失败事务整体回滚、Work v6→v7 旧工单新列为 NULL、非法 Agenda payload 写入前拒绝。

### P1-6 文档同步
- 新增 `docs/architecture/poc-13-organization-model.md`；新增 ADR-161/162/163；修订 ADR-160、poc-13 文档、runbook、security audit、README、PROJECT-ROADMAP（POC-13 状态写为“POC-13.1 收尾修复后待验收”）。

## 3. 验收读数

- 全量非 Docker 测试：待填
- POC-13 专项与新增测试：待填
- Demo poc10–poc13：待填
- `npm run audit:legacy`：ok=true, findings=[]
- `npm run security:posture`：security_ready_for_review；关键锁定状态保持 ROOT NOT ENROLLED / NO FORMAL GOVERNANCE RULE ACTIVATED / PRODUCTION IMPORT LOCKED / sqlite_encryption_unavailable；`production_readiness=not_ready`。
- CI：待填
- Docker 既有真实失败：待填

## 4. 对照 POC-13 任务书 15 条完成标准

| # | 标准 | 结论 | 依据 |
|---|---|---|---|
| 1 | 不重复创建既有实体 | 满足 | Org Event Store 单流复用 Principal/Membership/Role/Meeting/Decision/Mandate/WorkPackage/Review；OM1–OM16、Demo |
| 2 | Member 从 Principal + Membership + RoleAssignment 派生 | 满足 | `committeeOverview` members/memberHistory；OM 系列 |
| 3 | Chair 身份与权限严格分离 | 满足 | semanticKey=`committee.chair`；Chair 无 Mandate 被拒；Demo 第 3 步 |
| 4 | 多层委员会无隐式权限继承 | 满足 | Demo 第 5 步；OM 系列 |
| 5 | Agenda/AgendaItem 正式可版本化可审计 | 满足 | POC-13 事件与投影；POC-13.1 payload 收紧、amend 仅最新冻结版本 |
| 6 | Meeting 开启议程快照可验证 | 满足 | `agendaId`+`agendaContentHash`；AGENDA_CONTENT_HASH_MISMATCH / MEETING_AGENDA_HASH_MISMATCH |
| 7 | Decision 与 Resolution 职责与来源清晰 | 满足 | 仅 adopted、同 Decision 唯一 issued |
| 8 | Resolution→Mandate 链路明确，Decision 不自动授权 | 满足 | `basisResolutionId`；Demo 第 10–11 步 |
| 9 | Minutes 引用 Agenda/Decision/Resolution | 满足 | 同会议同委员会校验；OIC2 |
| 10 | WorkPackage 组织来源受约束跨领域关系 | 满足 | Resolution/AgendaItem/Mandate 校验；OIC3 |
| 11 | Independent Review 独立性与 Evidence 绑定继续有效 | 满足 | RV7、EV13、OIC5；Demo 第 14 步 |
| 12 | 新旧 Schema、Projection Rebuild、历史兼容 | 满足 | PM1–PM3；D4、`projection-rebuild.test.mjs` |
| 13 | 组织 Integrity/Reconciliation 发现关系断裂 | 满足 | OIC1–OIC5；统一共享审计模块；fail-closed |
| 14 | 未降低既有权限或安全约束 | 满足 | ACTION_CATALOG_VERSION 升级不自动扩权；OA1–OA3；`audit:legacy` ok |
| 15 | Demo 与文档与真实实现一致 | 满足 | Demo 实测退出码 0；poc-13 Demo 含读写分离与 fail-closed 演示；文档同步 |

## 5. 未验证与待批准

- 真实模型商业 API 未调用；真实 Vault 写入 `live_write_not_verified`；Root 未注册；正式治理未激活；Production Import 锁定；SQLite 未加密；`production_readiness=not_ready`。
- Docker 不可用，既有 Docker CI 真实失败原样保留；不安装 Docker/WSL。
- 跨机器/跨用户 Worker Token 与 Job 验证未做；Runtime Supervisor Resume 未实现、不得伪造；Controlled Worker Adapter 保持 `resume:false`。
- 制度性问题（主席人数/任期/表决权/法定人数/通过门槛/秘密投票/生效程序）保留待批准，POC-13.1 未写入生产规则。
- 结论：POC-13.1 收尾修复后仍待用户验收，不进入正式治理或 POC-14 实施。

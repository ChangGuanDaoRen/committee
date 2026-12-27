# POC-13：Committee Organization Model

> 基线：`0f5c0e5094ca40884a3ffacec5bdb981efa31d8a`（POC-12.9）
> 分支：`feat/poc-13-organization-model`
> 状态：实施完成，待独立审查与验收

## 一、结论

POC-13 把委员会组织模型实体化：在不重建 Principal / Membership / RoleDefinition / RoleAssignment / Meeting / Proposal / Vote / Decision / Minutes / Mandate / WorkPackage / Independent Review 的前提下，补齐 **Agenda、AgendaItem、Resolution** 三个缺失实体，并把 **Role 语义标识、会议议程冻结绑定、Minutes 关联、Resolution→Mandate 依据链、WorkPackage 组织引用、Committee Overview 与关系完整性审计** 全部接入既有 Org Event Store 单流。

统一领域关系：`Principal → Membership → RoleAssignment（Chair 是职务身份，不是授权）→ Meeting → Agenda → AgendaItem → Proposal → Vote → Decision → Resolution → Mandate → WorkPackage → Run / Artifact → Independent Review → Minutes`。

Chair ≠ Authority、层级不隐式继承、Resolution 不自动签发 Mandate 三条语义保持成立。`production_readiness = not_ready`。

## 二、已有实体盘点与复用（不重复建模）

| 实体 | 既有实现 | POC-13 处理 |
|---|---|---|
| Principal | `src/domain/organization-service.mjs`（`registerPrincipal`） | 复用，不新建 Agent 身份系统 |
| Committee | 同上（`createCommittee`，含父子环检测） | 复用；`committeeOverview.hierarchy` 显式输出祖先/子/后代 |
| Membership | 同上（`grantMembership` / `revokeMembership` 级联） | 复用 |
| RoleDefinition | 同上（`defineRole`） | 新增可选 `semanticKey`，同委员会内唯一（`ORG_ROLE_SEMANTIC_KEY_DUPLICATE`）；Bootstrap 主席自动带 `committee.chair` |
| RoleAssignment | 同上（`assignRole` / `revokeRole`） | 复用；Chair 由语义键识别，撤任/重新任命保留历史 |
| Meeting | `src/governance/governance-service.mjs` | 开启时冻结并绑定最新议程（`agendaId` + `agendaContentHash`）；历史无议程会议 `agendaId=null` 兼容 |
| Agenda | 新增 | `org_projection_agenda` + 事件 `AgendaCreated` / `AgendaFrozen` / `AgendaAmended` |
| AgendaItem | 新增 | `org_projection_agenda_item` + 事件 `AgendaItemAdded` / `AgendaItemReordered` |
| Proposal / Vote / Decision | `governance-service.mjs` | 复用；AgendaItem 可引用同会议同委员会 Proposal |
| Resolution | 新增 | `org_projection_resolution` + 事件 `ResolutionIssued` / `ResolutionSuperseded`；唯一签发、版本更正、Hash |
| Minutes | `governance-service.mjs` | 新增 `agendaId` / `agendaItemIds` / `proposalIds` / `resolutionIds` 正式关联（同会议同委员会校验） |
| Mandate | `src/domain/mandate-service.mjs` | 新增可选 `basisResolutionId`，继承 `decisionId`，仍须显式签发与完整校验 |
| WorkPackage | `src/knowledge/work/` | 新增 `resolutionId` / `agendaItemId` / `mandateId` 组织引用（跨委员会/失效 Mandate 拒绝） |
| Independent Review | `work-service.mjs` | 复用；完整性审计校验 Reviewer 成员资格、证据 Hash 与自复核 |

## 三、关键语义与约束

1. **Chair 是职务身份，不是授权**：Chair 由 `RoleDefinition.semanticKey='committee.chair'` + `RoleAssignment` 表达；无 Mandate 时任何治理读写均 `AUTH_POLICY_DENIED`。撤销 Mandate 后 Chair 仍存在但不可操作。
2. **层级不隐式继承**：上级委员会主席不自动拥有下级委员会权限；跨委员会动作由既有策略门禁拒绝。
3. **Agenda 版本化与冻结**：`AgendaCreated(draft)` → `AgendaItemAdded` / `AgendaItemReordered` → `AgendaFrozen(contentHash)`；会议开启自动冻结最新 draft（或校验已冻结 Hash 一致）；开启后旧议程不可改，只能 `AgendaAmended` 追加补充版本（复制条目、新 revision、可追溯 `supersedesAgendaId`）。
4. **AgendaItem 引用边界**：`itemType ∈ {report, discussion, deliberation, vote}`；引用 Proposal 必须同会议同委员会，跨会议/跨委员会拒绝。
5. **Resolution 只能来自 adopted Decision**：非 adopted 拒绝；同一 Decision 唯一有效 Resolution；更正通过 `ResolutionIssued(supersedesResolutionId)` 生成新版本并把旧版置 `superseded`，不可反向篡改；内容 Hash 覆盖 decision/committee/meeting/proposal/title/body/version。
6. **Resolution 不自动签发 Mandate**：签发 Mandate 仍走 `issueMandate` 显式动作与原有完整策略校验；`basisResolutionId` 只作为来源引用，必须真实存在、`issued`、同委员会，并与 `basisDecisionId` 一致。
7. **Minutes 关联**：`agendaId`、`agendaItemIds`、`proposalIds`、`resolutionIds` 必须真实存在且同会议同委员会；Hash、批准不可改、更正新版本语义保持不变。
8. **WorkPackage 组织引用**：`resolutionId` / `agendaItemId` / `mandateId` 必须属于当前委员会；Resolution 必须 `issued`；Mandate 必须 `active` 且在有效期内；Resolution 与 AgendaItem 必须同会议；Mandate 来源 Resolution 若存在必须一致。
9. **Committee Overview**：`queries.organization.committeeOverview(actorContext, { committeeId })` 按 `organization.committee.read` 授权返回成员/历史/职务/主席/授权/会议/议程/提案/表决/决策/决议/纪要/工作包与 `relationshipSummary`。
10. **关系完整性审计**：`organizationModel.integrity(actorContext, { committeeId })` 只读审计委员会父子环、Membership/Principal、Role 语义键唯一、Agenda/AgendaItem/Resolution 归属与 Hash、Meeting 议程绑定、Minutes 关联、WorkPackage 组织引用与 Review 绑定；公开 API 仅支持范围审计，必须显式传 `committeeId`，范围外异常不泄露；全局内部审计仅由维护者通道 `queries.integrityAudit()` 执行。

## 四、事件、投影与版本兼容

- `EVENT_SCHEMA_VERSION` 4 → **5**；`DB_SCHEMA_VERSION` 5 → **6**；`WORK_DB_SCHEMA_VERSION` 6 → **7**。
- 新增事件类型：`AgendaCreated`、`AgendaItemAdded`、`AgendaItemReordered`、`AgendaFrozen`、`AgendaAmended`、`ResolutionIssued`、`ResolutionSuperseded`。
- Org Store 迁移 5→6（`src/persistence/migrations.mjs`）补列：`org_projection_role_definition.semantic_key`、`org_projection_mandate.basis_resolution_id`、`org_projection_meeting.agenda_id/agenda_content_hash`、`org_projection_minutes.agenda_id/agenda_item_ids_json/proposal_ids_json/resolution_ids_json`、`org_projection_agenda.created_by`、`org_projection_resolution.created_by`。
- Work Store 迁移：`work_package` 补列 `resolution_id` / `agenda_item_id` / `mandate_id`。
- 历史数据保持兼容：旧会议 `agendaId=null`、旧 Minutes 关联数组为空、旧 Role `semantic_key=null`、旧 Mandate `basis_resolution_id=null`、旧 WorkPackage 组织引用为 `null`；不伪造历史事实。

## 五、公开 API（新增）

- `governance.createAgenda / addAgendaItem / reorderAgendaItems / freezeAgenda / amendAgenda / getAgendaView`
- `governance.issueResolution / supersedeResolution / getResolution / listResolutions`
- `queries.organization.committeeOverview`
- `organizationModel.integrity`
- `commands.defineRole` 新增 `semanticKey`；`commands.issueMandate` 新增 `basisResolutionId`；`workPackages.create` 新增 `resolutionId` / `agendaItemId` / `mandateId`；`governance.draftMinutes` 新增议程与组织关联字段。

## 六、测试与读数

### 本机读数

- `npm run test:non-docker`：**1517 tests / 1511 pass / 0 fail / 6 skipped**
- POC-13 专项测试：`tests/governance/organization-model.test.mjs`（OM1–OM5）、`organization-model-relations.test.mjs`（OM7–OM16）、`organization-model-resolution.test.mjs`（OM6），**16/16 pass**
- 治理/领域/工作包相关回归：`tests/governance/ tests/domain/ tests/knowledge/work-*.test.mjs` **274/274 pass**
- 全部 Demo（poc10–poc13）：**15/15 exit 0**
- `npm run audit:legacy`：`ok=true, findings=[]`

### Git 与 CI

- 分支：`feat/poc-13-organization-model`
- 基线：`0f5c0e5094ca40884a3ffacec5bdb981efa31d8a`
- 提交：
  - `493ee51` feat(poc-13): materialize organization model entities and cross-domain relations
  - `00ba411` test(poc-13): add organization model entity, relation and resolution tests
  - `6eabb42` docs(poc-13): report, runbook, security audit, ADR-158..160, demo and CI
- 代码完成 HEAD：`6eabb42`（后续仅文档回填提交，不改变代码）

POC-12.2 非 Docker Workflow（`6eabb42`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51924077515

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51924077515/job/160537928228 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51924077515/job/160537928300 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51924077515/job/160537928042 |

POC-09 CI（Docker，`6eabb42`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51924077493
- Windows platform (DPAPI)：**success**
- Linux unit + integration：**failure**（既有 Docker 相关单测失败保留：DW9/DW10 错误映射）
- Linux Docker (real containers)：**failure**（真实隔离失败保留：DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN）
- 未修绿、未跳过、未放宽断言。

## 七、已完成但仅 Fake Provider 验证 / 历史不可验证 / 仍未验证 / 已知失败

- **已完成并有测试证明**：组织实体盘点与复用、Role 语义键唯一、Chair≠Authority、层级不继承、Agenda 版本/冻结/Hash/补充版本、AgendaItem 跨会议跨委员会拒绝与重排、Resolution 唯一签发/版本/不可反向篡改、Resolution→Mandate 依据链、Minutes 组织关联、WorkPackage 组织引用 fail-closed、Committee Overview、关系完整性审计与范围隔离、投影重建一致与篡改检测。
- **已完成但仅合成数据验证**：所有 POC-13 测试与 Demo 使用合成组织、合成 Vault、Fake Model Provider 与临时目录；未接触真实委员会、真实 Vault、真实 Root。
- **历史数据不可验证**：历史会议无 Agenda、历史 Minutes 无组织关联、历史 Mandate 无 Resolution 依据、历史 WorkPackage 无组织引用，均保持 `null`/空数组，不补造。
- **仍未验证**：真实 Root Enrollment、正式 Governance Activation、Production Import、SQLite 加密、真实 Vault 写入、真实商业模型 API、跨机器 Windows 安全边界、Runtime Supervisor Resume。
- **已知失败**：GitHub Docker CI 既有真实失败保留（DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN、DW9/DW10 错误映射），未修绿、未跳过、未放宽断言。
- **未开启**：POC-13 不进入正式多 Agent 并行执行；`production_readiness = not_ready`。

## 八、下一步

建议独立审查通过后进入 POC-14（多 Agent 执行与组织内协作）；在此之前维持单 Agent 受控执行与 `production_locked` 默认。

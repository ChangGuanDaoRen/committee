# POC-13 安全审计

| 威胁 | 控制 | 测试 |
|---|---|---|
| Chair 职务被当作执行权限 | Chair 仅由 RoleAssignment 语义识别；所有治理动作走 Mandate 策略门禁 | OM1、OM9 |
| 上级委员会主席隐式操作下级委员会 | 无跨委员会 Mandate 即 `AUTH_POLICY_DENIED`；层级仅作只读关系展示 | OM2、OM7 |
| 语义角色重复导致 Chair 认定歧义 | 同委员会 `semanticKey` 唯一（`ORG_ROLE_SEMANTIC_KEY_DUPLICATE`）；历史 null 不参与冲突 | OM7 |
| 会议开启后篡改议程 | 开启时冻结并绑定 `agendaId` + `agendaContentHash`；旧议程 frozen 不可改；补充走 `AgendaAmended` 新版本 | OM10、OM11 |
| 议程项跨会议/跨委员会引用提案 | 校验 Proposal 的 `meeting_id` 与 `committee_id`，否则 `GOVERNANCE_CROSS_COMMITTEE_REFERENCE` | OM11 |
| 非 adopted Decision 被签发为正式决议 | `issueResolution` 要求 `outcome=adopted`（`GOVERNANCE_DECISION_NOT_ADOPTED`） | OM12、OM13 |
| 同一 Decision 多份有效 Resolution / 反向篡改 | 唯一有效签发；更正生成新版本并置旧版 `superseded`；内容 Hash 校验 | OM12 |
| Resolution 自动授予权限 | Resolution 不自动签发 Mandate；`basisResolutionId` 仅来源引用，仍须显式签发与完整 Mandate 校验 | OM13 |
| 跨委员会 Resolution 作为 Mandate 依据 | `basisResolutionId` 必须同委员会、`issued` 且与 `basisDecisionId` 一致 | OM13 |
| 纪要引用不属于本会议的组织对象 | `draftMinutes` 对 agenda / agendaItem / proposal / resolution 全部校验同会议同委员会 | OM14 |
| WorkPackage 引用失效或跨委员会组织对象 | `resolutionId` / `agendaItemId` / `mandateId` 校验归属、状态、有效期与会议一致 | OM15 |
| 关系断裂与投影篡改不可见 | `organizationModel.integrity` 只读审计（含环、引用、Hash、Review 绑定）；范围外异常不泄露 | OM16 |

## 未验证
真实 Root Enrollment、正式 Governance Activation、Production Import、SQLite 加密、真实 Vault 写入、真实商业模型 API、跨机器 Windows 安全边界、Runtime Supervisor Resume 均未验证；`production_readiness=not_ready`。

## POC-13.1 收口
- 统一完整性审计模块 `src/governance/organization-integrity.mjs`；Work Store 依赖失败 `WORK_AUDIT_DEPENDENCY_UNAVAILABLE` fail-closed；公开 API 仅范围审计。
- 治理写动作独立（ADR-161），领域服务入口要求可信 ActorContext。
- `workService.complete()` 复核当前 review 授权；撤销 Mandate/Membership 后旧 Review 失效。
- POC-13.2：日期损坏 Mandate、Work Store 缺失/读取异常、范围孤儿与恢复跳过审计全部 fail-closed（ADR-164）；恢复 POC-13 Membership/RoleAssignment/RoleDefinition.semantic_key/Ballot 覆盖。

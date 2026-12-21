# POC-05：组织治理、会议与决议

> 日期：2026-12-21
> 阶段：POC-05（Governance / Meeting / Proposal / Vote / Decision / Minutes / Decision-to-Mandate）
> 基线：`7189801e037f95e7b18f01a8c75f3ea6199b0bb5`（POC-04）
> 结论：**会议生命周期、出席、提案、表决、确定性计票、决议、纪要、Governance Policy Gate、候选规则版本体系、Decision→Mandate 依据关联、事件与投影重建均已实现并通过测试。总测试 476 项全部通过。**
> 边界：**没有真实 Root、真实组织、真实成员任命、正式规则激活。候选规则仅用于 `test_only`。**

---

## 1. 本阶段解决了什么问题

POC-04 解决了「谁能启动执行、执行引擎能请求什么」。POC-05 要解决「组织如何形成共同意志」。

关键区分：

| 概念 | 不是什么 | 是什么 |
|---|---|---|
| 会议 | 多 Agent 聊天记录 | 正式议事程序，有冻结的选举人与规则版本 |
| 决议 | 模型输出 | 由 VoteCast 事件确定性计算出的组织事实 |
| Mandate | 决议的自动产物 | 独立授权事实，必须重新过授权门禁 |
| 纪要 | 事件流副本 | 版本化、可批准、引用决议的正式记录 |

**Decision adopted 不等于 Mandate 生效。** 这是本阶段最重要的约束，用代码强制：签发 Mandate 时仍要过 Trusted ActorContext + `authorization.mandate.issue` + Organization Policy Gate + 全部字段校验，另外还要逐项比对决议里的 `mandateIntent`。

---

## 2. 核心领域模型

### 2.1 Meeting

```text
meetingId, committeeId, title, description
scheduledAt, openedAt, closedAt, cancelledAt
status: scheduled | open | closed | cancelled
ruleSetId, ruleSetVersion, ruleSetFingerprint
electorateMembershipIds（冻结于 MeetingOpened）
electorateSnapshotHash（SHA-256）
createdBy, createdAt
```

状态机：

```text
scheduled → open        （冻结选举人）
scheduled → cancelled
open      → closed
```

**不允许**：已取消重开、已关闭重开、已结束继续议事。

`MeetingOpened` 冻结的是 **Membership ID**，不是 Principal ID。这样「退出后重新加入产生新 Membership」不会被旧授权误认。

### 2.2 Attendance

独立组织事实，不是投票。

约束：会议必须 open；Membership 属于会议委员会；在冻结名单内；`principalId` 必须与可信身份一致（**不允许代签到**）；同一 Membership 最多一条。

### 2.3 Proposal

```text
proposalId, meetingId, committeeId
proposerPrincipalId, proposerMembershipId
title, description, proposalType
mandateIntent（可选）
revision, status
```

状态：`submitted | voting | decided | withdrawn | deferred`。

规则：

1. 提案人必须是该委员会有效成员；身份由 ActorContext 派生。
2. revision 严格递增，历史事件不覆盖。
3. `VoteOpened` 后禁止修订与撤回。
4. 一个 Proposal 最多一个 Vote 和一个 Decision。
5. 延期不等于否决；撤回不产生 Decision。

### 2.4 Vote

```text
voteId, meetingId, proposalId, committeeId
ruleSetId/Version/Fingerprint
eligibleMembershipIds（冻结）, attendingMembershipIds（冻结）
quorumRequired, proposalRevision
openedAt, closedAt, outcome
forCount, againstCount, abstainCount, attendingCount, eligibleCount
```

**票数完全由 `VoteCast` 事件重算**，绝不接受调用方传入 `forCount` / `tally`。测试 `GT12` 专门传入伪造的 `forCount: 999, outcome: 'adopted'`，结果仍由选票决定。

### 2.5 Decision

```text
decisionId, meetingId, proposalId, voteId, committeeId
outcome: adopted | rejected | no_quorum
ruleSetId/Version/Fingerprint
proposalRevision, tally, recordedAt
```

不可修改。没有 `updateDecision` / `deleteDecision`。后续更正需要新的制度事件（本阶段只保留扩展空间）。

### 2.6 Minutes

```text
minutesId, meetingId, version, content, contentHash(SHA-256)
referencedEventIds, decisionIds, supersedesMinutesId
status: draft | approved
createdBy, approvedBy, approvedAt
```

- 只能在会议 `closed` 后起草。
- 引用 Decision 必须存在且属于同一会议。
- 批准前校验 `contentHash === SHA-256(content)`。
- 批准后不可原地改；更正走新版本 + `supersedesMinutesId`。
- **不默认让主席/秘书/Root 拥有批准权**：批准权限来自 `governance.minutes.approve` Mandate。

---

## 3. 候选治理规则（不是正式制度）

### 3.1 为什么规则必须是数据而不是表达式

若允许任意 JS / Rego / CEL 表达式，「谁赢」就变成「谁能写对表达式」。规则必须可枚举、可版本化、可指纹化、可审计。

`validateRuleSet` 拒绝未知字段——规则对象就是合同，多一个字段都可能是绕过点。

### 3.2 三态与硬约束

状态：`candidate` / `test_only` / `active`。

**`active` 一律拒绝注册**（`GOVERNANCE_RULE_ACTIVE_NOT_ALLOWED`）。正式制度必须由用户批准，工程实现者不得自行激活。

硬约束（声明即拒绝）：

| 能力 | 要求 |
|---|---|
| 代理投票 | false |
| 秘密投票 | false |
| 改票 | false |
| 主席额外票 | false |
| 角色加权投票 | false |
| 每人票数 | 1 |
| 每个提案表决次数 | 1 |

### 3.3 candidate.simple-majority.v1

| 项目 | 候选规则 |
|---|---|
| 投票权 | 每个有效 Membership 一票 |
| 资格 | MeetingOpened 时冻结的有效成员 |
| 出席 | 必须有显式 AttendanceRecorded |
| 法定人数 | 严格过半 `floor(n/2)+1` |
| 选项 | for / against / abstain |
| 通过 | for > against |
| 平票 | 不通过 |
| 弃权 | 计入出席与法定人数，不进赞成/反对分母 |

法定人数实测：1→1，2→2，3→2，4→3，5→3。

### 3.4 仍未正式激活的制度决定

以下全部**未决定**，必须由用户批准：

正式法定人数、正式通过门槛、是否允许弃权、秘密投票、代理投票、平票处理、主席特殊权限、紧急决议、书面决议、跨委员会联席会议、根治理保留权力、正式中央委员会成立与成员任命。

---

## 4. Governance Policy Gate

`src/authorization/governance-policy-gate.mjs`。每个治理命令必须经过：

1. **本实例绑定的** Authenticator 校验 ActorContext。
2. 动作必须属于 `governance` 域。
3. `committeeId` **必填**（缺失即拒绝，不允许绕过范围匹配）。
4. 委员会必须存在且 `active`。
5. 复用 `evaluateOrganizationPolicy` 做授权评估。
6. 再显式核对命中 Mandate 的 `committee_id` **精确匹配**。

**权限来自 Mandate，不来自职务名称。** 测试 `GA8` 给成员一个「会议主席」`leadership` 职务但不签治理 Mandate，所有治理操作仍被拒绝。

---

## 5. Decision → Mandate 责任链

### 5.1 流程

```text
Proposal（含 mandateIntent）
   → Vote
   → Decision(adopted)
   → assertDecisionBasis（13 项比对）
   → issueMandate（basisDecisionId = decisionId）
   → 仍过 Organization Policy Gate
```

### 5.2 逐项比对（`assertIntentMatchesMandate`）

1. `granteePrincipalId`
2. `membershipId`
3. `basisRoleAssignmentId`
4. `actions`（排序后逐项）
5. `toolIds`（排序后逐项）
6. `resourceScope.resourceTypes`
7. `resourceScope.resourceIds`
8. `resourceScope.dataDomains`
9. `constraints.maxRisk`
10. `constraints.maxInvocationMs`
11. `constraints.maxOutputBytes`
12. `constraints.networkAllowed`
13. `validFrom` / `expiresAt` / `delegable` / `maxDelegationDepth`

任一不同即 `GOVERNANCE_PROPOSAL_INTENT_INVALID`。

### 5.3 唯一性

`org_projection_mandate.basis_decision_id` 带部分唯一索引（`WHERE basis_decision_id IS NOT NULL`），历史 Mandate 的 NULL 不参与唯一性。

**一个 Decision 最多对应一个 Mandate**，即使该 Mandate 后来被撤销也不能重用。重新授权需要新的正式决策过程。

---

## 6. 事件与投影

### 6.1 新增 15 类事件

`MeetingScheduled`、`MeetingOpened`、`MeetingAttendanceRecorded`、`MeetingClosed`、`MeetingCancelled`、`ProposalSubmitted`、`ProposalAmended`、`ProposalWithdrawn`、`ProposalDeferred`、`VoteOpened`、`VoteCast`、`VoteClosed`、`DecisionRecorded`、`MeetingMinutesDrafted`、`MeetingMinutesApproved`。

全部进现有 Org Store 事件流（**不新建第四套事实域**）。

### 6.2 数据库 v5 / 事件 v4

新增 7 张投影表：`meeting`、`attendance`、`proposal`、`vote`、`ballot`、`decision`、`minutes`。

`org_projection_mandate` 增加 `basis_decision_id`。

v4 → v5 迁移用**条件式补列**：老库（v0/v1/v2）直升 v5 时表还不存在，跳过 ALTER 由 CREATE 建出带新列的表；已存在旧表才补列。

### 6.3 重建一致性

`deriveProjectionRows` 是共享纯逻辑，Db 与 Memory 两个 applier 都消费它——避免两套 projector 分叉。

`readSnapshot` 在同一读事务内取 revision + 全部 14 类投影，保证一致快照。

---

## 7. 并发与原子性

- 所有写命令用 `store.readSnapshot()` 取一致性快照，用该快照 revision 提交。
- **`VoteClosed` + `DecisionRecorded` 同批原子提交**（`appendMany` + 同一 `expectedRevision`）。不存在「决议写了但表决没关」的半完成状态。
- 幂等键：`meeting:<id>`、`attendance:<meeting>:<membership>`、`vote-cast:<vote>:<membership>`、`decision:<id>` 等。
- `ballot` 投影主键 `(vote_id, membership_id)` 从数据库层保证一人一票。

---

## 8. 公开 API

```js
committee.governance
```

24 个方法：

| 类别 | 方法 |
|---|---|
| Meeting | `scheduleMeeting` / `openMeeting` / `closeMeeting` / `cancelMeeting` |
| Attendance | `recordAttendance` |
| Proposal | `submitProposal` / `amendProposal` / `withdrawProposal` / `deferProposal` |
| Vote | `openVote` / `castVote` / `closeVote` |
| Minutes | `draftMinutes` / `approveMinutes` |
| 查询 | `getMeeting` / `listMeetings` / `getProposal` / `listProposals` / `getVote` / `listVotes` / `getDecision` / `getMinutes` |
| 依据校验 | `assertDecisionBasis` |
| 元信息 | `listRuleSets` |

全部先过 Governance Policy Gate，再进领域服务。查询结果 `deepFreeze`。不接受调用者自报 `actorRef` / `principalId` / `tally`。

---

## 9. 测试结果

| 命令 | tests | pass | fail | skip | exit |
|---|---:|---:|---:|---:|---:|
| `npm test` | 476 | 476 | 0 | 0 | 0 |
| `npm run test:persistence` | 77 | 77 | 0 | 0 | 0 |
| `npm run test:domain` | 110 | 110 | 0 | 0 | 0 |
| `npm run test:authorization` | 90 | 90 | 0 | 0 | 0 |
| `npm run test:gateway` | 51 | 51 | 0 | 0 | 0 |
| `npm run test:runtime` | 75 | 75 | 0 | 0 | 0 |
| `npm run test:governance` | 73 | 73 | 0 | 0 | 0 |

演示：`poc01` / `poc02` / `poc03` / `poc04` / `poc04:my-agent` / `poc05` 全部 exit 0，临时目录已清理。

### 9.1 测试驱动发现并修复的真实缺陷

1. **v4→v5 迁移对老库失败**：迁移假设 `org_projection_mandate` 已存在，但 v0/v1/v2 直升 v5 时该表还没建，报 `no such table`。改为条件式补列。
2. **`basis_decision_id` 未写入投影**：`deriveProjectionRows` 有该字段，但 Db applier 的 INSERT 语句漏了这一列，导致唯一性检查失效、同一 Decision 可以签发多个 Mandate。修复后测试 `GV27` 通过。
3. **`authError` 未导入**：治理查询遇到不存在的对象时抛 `ReferenceError` 而非稳定错误码。

---

## 10. 已知限制与未实现

### 10.1 本阶段刻意未实现

- 真实 Root 身份、凭据、Bootstrap、Root Charter 激活。
- 真实中央委员会、真实成员任命。
- **正式生效的**法定人数、通过门槛、弃权规则、平票规则。
- 秘密投票、代理投票、改票、加权投票、主席决定票。
- 紧急决议、书面决议、跨委员会联席会议。
- 决议撤销 / 更正制度（只保留扩展空间）。
- 提案的附件、评论、逐条审议。
- 前端界面、旧项目数据迁移。
- 真实模型与真实工具接入（POC-04 的 Worker 仍无 OS 沙箱）。

### 10.2 已知技术限制

1. **`outcome` 由服务端计算，但依赖规则注册表的正确性**。若注册表被恶意替换（同进程代码），计票语义可被改变。这是「进程内任意代码执行」威胁的一部分。
2. **会议开启后成员资格变化不影响该次会议的冻结名单**。这是候选规则的选择，不是通用制度。
3. **一个 Proposal 只能开一次表决**（候选规则硬约束）。正式制度可能允许多次，需要用户决定。
4. **纪要不强制覆盖全部决议**。可以只引用部分 Decision。
5. **没有定时任务**清理过期会议或表决。

### 10.3 安全边界

- 治理权限全部来自 Mandate，不来自职务名称。
- 每个治理写路径经过 Governance Policy Gate。
- Committee Scope 精确匹配，不继承父委员会。
- 生产模式（`production_locked`）不装任何候选规则，无 `__internal`，所有治理操作不可用。
- 未知动作默认拒绝。
- 客户端不能自报身份或计票结果。

---

## 11. 进入 POC-06 之前还需要什么

1. **用户必须批准正式治理制度**：法定人数、通过门槛、弃权、平票、秘密投票、代理投票。在此之前 POC-05 只能以 `test_only` + `candidate` 运行。
2. **真实 Root 凭据方案**仍是所有真实部署的阻塞项。
3. **Worker OS 级隔离**（POC-04 遗留）必须先解决，才能接入真实工具。
4. 若要做会议 UI，需要先确定会议制度的正式形态。

---

## 12. 复现方式

```bash
cd C:\committee
node --version            # 期望 v26.x
npm test                  # 476 项
npm run test:governance   # 73 项
npm run poc05             # 14 组 36 步演示
```

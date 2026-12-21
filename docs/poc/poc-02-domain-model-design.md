# POC-02 领域模型设计：最小组织实体

> **实施状态（2026-12-21 追加）**：本设计已在 POC-02 中实施，实施报告见
> [`poc-02-domain-core.md`](poc-02-domain-core.md)。以下为设计原文，保留不改。
>
> **实施中被采纳的决定**：Principal 三类型与 Root 唯一性；Member 不作独立实体（读模型）；
> Committee 单 active 顶级、环检测、归档前置条件；Membership 独立有效期、重加入新 id、
> 不承载 Role；RoleDefinition 与 RoleAssignment 分离；**D-8 采用级联撤销**（active RoleAssignment
> ⇒ active Membership）。
>
> **实施中被推迟的**：`charterRevisionRef` 仅保留字段，未实现章程内容；成员有效期与自动到期；
> 职务继承；代理任命；委员会改名与 Principal 改名事件；职务定义撤销事件。
>
> **实施中新增的**：`CommitteeArchived` 会级联撤销该委员会全部 active 成员与职务（设计原文只写了
> 「撤销该委员会所有 active RoleAssignment / Membership」，实施时确认顺序为「先职务后成员」）。

> 日期：2026-12-21
> 阶段：POC-01.1 的设计产出（**只写设计，不实现业务代码**）
> 前置：POC-01 Org Store 已验证事件存储、幂等、版本、投影重建、完整性、备份恢复
> 状态：**待用户批准**。本文件中标「待决」的条目属于制度选择，不由我单方面决定。

---

## 0. 本文的边界

**包含**：Principal、Member、Committee、Membership、RoleDefinition、RoleAssignment 的概念定义、不变量、事件目录、验收场景。

**不包含**：Root 凭据与认证、真实委员会、真实任命、授权判定（Mandate）、Tool Gateway、会议、Runtime、界面。

**关键原则**：POC-02 只证明「组织事实能被正确表达和约束」，不证明「谁有权做这些事」。后者是 POC-03。

---

## 1. 存储前提（承接 POC-01.1）

| 事项 | 结论 |
|---|---|
| 事件流 | 单一全局流 `org`，不分实体多流 |
| 事件追加 | 只追加，应用层无 UPDATE/DELETE，数据库触发器兜底 |
| 幂等 | 请求指纹 = streamId + eventType + payload + actorRef |
| 版本 | 全局 `expectedRevision`，单流内递增 |
| 投影 | 可丢弃重建，不是事实源 |
| 数据库版本 | `PRAGMA user_version`，与事件 `schema_version` 独立 |

**为什么 POC-02 仍用单流**：当前事件量在测试规模（几十到几百条），单流让「全局顺序」天然成立，避免跨流因果顺序问题。代价是所有写入串行化——这在单机单用户场景可接受。等真实出现并发瓶颈再设计多流，而不是现在预留假接口。

---

## 2. Principal

### 2.1 定义

Principal 是**具有身份和责任的行动主体**。组织里每一件被记录的事，都必须能追溯到某个 Principal。

### 2.2 三种类型

| 类型 | `kind` 值 | 是什么 | 本轮状态 |
|---|---|---|---|
| 用户根主体 | `user-root` | 唯一最高治理者，独立于任何职务 | **不实现认证**，只在模型里保留类型与唯一性约束 |
| Agent 主体 | `agent` | 由模型驱动的执行成员 | 只用合成数据 |
| 服务主体 | `service` | 系统组件/自动化流程，代表某个职责而非某个人 | 只用合成数据 |

### 2.3 字段

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `principalId` | string | 是 | 全局唯一，创建后不变 |
| `kind` | enum | 是 | `user-root` / `agent` / `service` |
| `displayName` | string | 是 | 展示名，可改（改名是单独事件，不是本事件） |
| `registeredAt` | ISO string | 系统生成 | 注册时间 |

### 2.4 约束

- `principalId` 全局唯一。
- `user-root` 类型在**整个组织里最多一个**。这是制度约束，POC-02 只做校验，不做认证。
- 同一 Principal 可以加入多个委员会（见 §5）。

### 2.5 待决

| 问题 | 为什么需要你定 |
|---|---|
| Root 是否必须显式注册，还是由系统在首次启动时预置 | 涉及根身份的来源与不可伪造性 |
| Root 的 `principalId` 是否允许改名/重建 | 涉及「根主体是否是同一个人」的连续性 |
| Service Principal 是否也受「加入委员会」约束 | 涉及自动化流程是否算组织成员 |

---

## 3. Member：独立实体还是 Principal 的参与档案

### 3.1 结论：**Member 不作为独立实体**

理由：

1. **它没有独立生命周期**。一个「成员」的诞生就是「某 Principal 加入了某 Committee」，结束就是「该 Membership 被撤销」。它没有独立于 Membership 的状态。
2. **它没有独立属性**。展示名属于 Principal；职务属于 RoleAssignment；加入时间属于 Membership。Member 自己没有任何字段。
3. **独立实体会制造双写**。若 Member 是实体，则 Membership 变更必须同步维护 Member，两者不一致时以谁为准会成为长期 bug 来源。
4. **术语需要 ≠ 建模需要**。日常说「委员」很方便，但那是 Principal + Membership + RoleAssignment 的合称，不是第四个东西。

### 3.2 那么「Member」这个词怎么用

作为**读模型概念**：查询时把 `Principal + Membership(+RoleAssignment)` 组合成「某委员会的成员列表」返回。它是投影，不是事件实体。

```text
Member(视图) = Principal
             + Membership(principalId, committeeId, 有效期)
             + [RoleAssignment(...)]  // 可能为空
```

### 3.3 待决

| 问题 | 为什么需要你定 |
|---|---|
| 是否需要一个「委员档案」承载跨委员会的个人简介 | 若要，它是 Principal 的属性还是独立档案？影响记忆分域设计 |
| 「委员」是否允许同时是 `user-root` | 若允许，根主体以委员身份参与会议时的权限如何计算 |

---

## 4. Committee

### 4.1 定义

Committee 是一个**动态组织机构**，可以设立、改组、归档。中央委员会与下级委员会是同一实体的不同层级位置，不是两种类型。

### 4.2 字段

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `committeeId` | string | 是 | 全局唯一，创建后不变 |
| `name` | string | 是 | 名称，可改组（单独事件） |
| `parentCommitteeId` | string \| null | 是 | `null` 表示顶级（中央）委员会 |
| `status` | enum | 是 | `active` / `archived` |
| `createdAt` | ISO string | 系统生成 | |
| `charterRevisionRef` | string \| null | 否 | 指向该委员会章程版本；**POC-02 只存引用，不实现章程内容** |

### 4.3 关于 `charterRevisionRef`

保留这个字段，但 POC-02 **不实现**章程本身。理由：委员会的很多权限将来要由章程决定，若现在不留引用位置，POC-03 加章程时要改事件结构。

但本轮**不建章程表、不做章程版本**，字段值恒为 `null`。这是「预留位置」而非「预留功能」。

### 4.4 约束

- `committeeId` 全局唯一。
- `parentCommitteeId` 要么为 `null`，要么指向一个**存在且 `active`** 的委员会。
- 委员会不能把自己设为父级。
- 委员会层级不能形成环（A→B→C→A）。
- `archived` 状态的委员会不能再作为新委员会的父级。

### 4.5 事件语义

| 事件 | 语义 | 何时用 |
|---|---|---|
| `CommitteeCreated` | 设立一个委员会 | 首次创建 |
| `CommitteeParentChanged` | 改组：改变父级 | 组织调整 |
| `CommitteeArchived` | 归档：不再接受新成员、不再作为父级 | 撤销/合并后 |

**没有 `CommitteeRenamed`**：POC-02 不做改名，避免事件目录膨胀。若需要，POC-03 再加。

### 4.6 待决

| 问题 | 为什么需要你定 |
|---|---|
| 归档的委员会是否保留其历史成员与任命 | 建议保留（历史不得丢失），但这是制度选择 |
| 是否允许「合并两个委员会」 | 这是改组的一种，还是单独制度 |
| 中央委员会是否允许多个 | 建议唯一，需你确认 |
| 委员会深度是否设上限 | 影响层级遍历与 UI 展示 |

---

## 5. Membership

### 5.1 定义

Membership 表达**一个 Principal 与一个 Committee 之间的正式成员关系**，有独立的有效期与历史。

### 5.2 为什么 Membership 不能承载 Role

如果把 `role` 塞进 Membership，会产生三个问题：

1. **一人多职无法表达**。同一成员在同一委员会既可以是「审计员」又是「轮值主席」。
2. **职务变动会污染成员历史**。成员关系没变，只是换了职务，却要改 Membership 记录。
3. **成员资格与职务授予的权力来源不同**。加入委员会与获得某个职务，在制度上通常是两次不同的决定。

因此：**Membership 只表达「是成员」，职务由 RoleAssignment 表达。**

> 注意：POC-01 的 `org_projection_membership` 表里有一个 `role` 列，那是早期简化。POC-02 落地时需要迁移掉，改由 RoleAssignment 承载。这是已知的技术债，记录在案。

### 5.3 字段

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `membershipId` | string | 是 | 每次加入生成新的唯一 id |
| `principalId` | string | 是 | 必须指向存在的 Principal |
| `committeeId` | string | 是 | 必须指向存在且 `active` 的 Committee |
| `grantedAt` | ISO string | 系统生成 | |
| `revokedAt` | ISO string \| null | 否 | 撤销时间 |
| `status` | enum | 是 | `active` / `revoked` |

### 5.4 退出后重新加入

**采用「每次加入生成新的 Membership」**，而不是复用旧记录。

理由：成员关系有独立的时间区间，撤销与重新加入是两个不同的组织事实。复用同一条记录会丢失「中间退出过」这件事。

```text
m-001: principalId=p-1, committeeId=c-1, granted=2026-01, revoked=2026-03
m-002: principalId=p-1, committeeId=c-1, granted=2026-05, revoked=null
```

查询「p-1 现在是 c-1 的成员吗」→ 找 `status='active'` 的记录。
查询「p-1 在 c-1 的历史」→ 取全部记录，按时间排序。

### 5.5 约束

- `membershipId` 全局唯一。
- `principalId` 必须指向存在的 Principal。
- `committeeId` 必须指向存在且 `active` 的 Committee。
- 同一 `(principalId, committeeId)` **同时最多一条 `active`** 记录（防止重复加入）。
- 撤销后可以重新加入，产生新的 `membershipId`。
- 撤销不删除记录，只把 `status` 改为 `revoked` 并写 `revokedAt`。

### 5.6 待决

| 问题 | 为什么需要你定 |
|---|---|
| 成员关系是否可以有「有效期」（到期自动失效） | 影响是否需要定时任务与到期事件 |
| 撤销成员时，其职务任命如何处理 | 见 §7.5，两种制度选择 |
| 是否允许「暂停」状态（非撤销但无权限） | 需要第三种状态还是用撤销+重新加入表达 |

---

## 6. RoleDefinition

### 6.1 定义

RoleDefinition 是**某个委员会可设置的正式职务定义**。它是「有哪些职务」，不是「谁担任」。

### 6.2 字段

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `roleDefinitionId` | string | 是 | 全局唯一 |
| `committeeId` | string | 是 | 职务属于哪个委员会 |
| `name` | string | 是 | 职务名，如「委员」「秘书」「轮值主席」 |
| `scope` | enum | 是 | `member` / `leadership`（POC-02 只区分层级，不定义具体权限） |
| `definedAt` | ISO string | 系统生成 | |

### 6.3 约束

- `roleDefinitionId` 全局唯一。
- `committeeId` 必须指向存在且 `active` 的 Committee。
- 同一委员会内 `name` 唯一。
- 职务定义**不承载权限**。POC-02 里 `scope` 只是标签，不做任何授权判定。真正的权限是 POC-03 的 Mandate。

### 6.4 待决

| 问题 | 为什么需要你定 |
|---|---|
| 职务是否允许跨委员会复用（一个「审计员」定义服务多个委员会） | 影响是否需要「职务模板」概念 |
| 职务是否可以有层级继承 | 若需要，`scope` 不够，要引入继承关系 |
| 归档委员会时其职务定义如何处理 | 建议保留但不可再任命 |

---

## 7. RoleAssignment

### 7.1 定义

RoleAssignment 表达**某个 Membership 在某个委员会中被正式任命为某个 RoleDefinition**。

它是 Membership 与 RoleDefinition 之间的关联，有自己的生命周期。

### 7.2 字段

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `roleAssignmentId` | string | 是 | 全局唯一 |
| `membershipId` | string | 是 | 必须指向该委员会内 `active` 的 Membership |
| `roleDefinitionId` | string | 是 | 必须指向同一委员会的 RoleDefinition |
| `assignedAt` | ISO string | 系统生成 | |
| `assignedBy` | string | 是 | 任命来源（Principal 引用）；POC-02 只记录，不验证其权限 |
| `revokedAt` | ISO string \| null | 否 | |
| `status` | enum | 是 | `active` / `revoked` |

### 7.3 约束

- `roleAssignmentId` 全局唯一。
- `membershipId` 必须指向存在的 Membership，且该 Membership 的 `status='active'`。
- `roleDefinitionId` 必须指向存在的 RoleDefinition，且其 `committeeId` 与该 Membership 的 `committeeId` **相同**。
- **非成员不能被任命**：Membership 不存在或已撤销时，任命必须被拒绝。
- 同一 `(membershipId, roleDefinitionId)` 同时最多一条 `active` 记录。
- 撤销后可以重新任命，产生新的 `roleAssignmentId`（历史保留）。

### 7.4 成员资格 ≠ 职务任命

这是本设计最重要的一条：

- 有 Membership 只说明「是成员」，不代表有任何管理权限。
- 有 RoleAssignment 才说明「担任某职务」。
- 但**即便有 RoleAssignment，POC-02 也不据此授予任何权限**——权限是 POC-03 的事。

### 7.5 撤销成员时其职务如何处理（两种制度选择）

| 方案 | 行为 | 优点 | 缺点 |
|---|---|---|---|
| **A. 级联撤销** | 撤销 Membership 时，其所有 `active` RoleAssignment 自动 `revoked`，写入 `revocationReason: 'membership_revoked'` | 状态简单，不会出现「非成员却有职务」 | 重新加入后需要重新任命 |
| **B. 保留待处理** | Membership 撤销后，RoleAssignment 标记为 `suspended`，等待人工决定 | 保留「本来要复职」的意图 | 引入第三态，且违反「非成员不能有职务」的直觉 |

**本设计建议方案 A（级联撤销）**，理由：它保持一条清晰不变量——「任何 `active` 的 RoleAssignment，其 Membership 必然 `active`」。这条不变量可以用测试直接守住。

但这是制度选择，**标为待决**。

### 7.6 待决

| 问题 | 为什么需要你定 |
|---|---|
| 撤销成员时职务是级联撤销还是挂起 | 见 §7.5，影响不变量与重新任命流程 |
| 是否允许「代理任命」（临时替代某人） | 需要额外字段表达期限与代理人 |
| `assignedBy` 是否需要验证其任命权限 | POC-02 不验证；POC-03 必须验证 |
| 同一人能否在同一委员会担任多个职务 | 建议允许（一人多职），需你确认 |

---

## 8. 不变量清单

POC-02 落地时，以下每条都应有对应的自动化测试。标「待决」的条目在用户决定前不实现为硬约束。

| 编号 | 不变量 | 状态 |
|---|---|---|
| INV-1 | 不存在自我父级委员会（`parentCommitteeId !== committeeId`） | 确定 |
| INV-2 | 委员会层级无环（祖先链遍历不得回到自身） | 确定 |
| INV-3 | 同一 Principal 可以加入多个委员会 | 确定 |
| INV-4 | Membership 必须指向存在的 Principal | 确定 |
| INV-5 | Membership 必须指向存在且 `active` 的 Committee | 确定 |
| INV-6 | RoleAssignment 必须指向存在的 Membership | 确定 |
| INV-7 | RoleAssignment 必须指向存在的 RoleDefinition | 确定 |
| INV-8 | RoleAssignment 的 RoleDefinition 必须属于同一委员会 | 确定 |
| INV-9 | 非成员（无 `active` Membership）不能被任命 | 确定 |
| INV-10 | 撤销成员资格时其有效职务按选定方案处理 | **待决**（级联撤销 vs 挂起） |
| INV-11 | 历史任命不得因当前变化而丢失（只改 status，不删记录） | 确定 |
| INV-12 | 同一 `(principalId, committeeId)` 同时最多一条 `active` Membership | 确定 |
| INV-13 | 同一 `(membershipId, roleDefinitionId)` 同时最多一条 `active` RoleAssignment | 确定 |
| INV-14 | `user-root` 类型 Principal 全组织最多一个 | 确定（仅校验，不认证） |
| INV-15 | 归档的 Committee 不能再接受新 Membership | 确定 |
| INV-16 | 归档的 Committee 不能再作为新 Committee 的父级 | 确定 |

### 8.1 关于环检测的实现位置

环检测在**写入时**做（`CommitteeParentChanged` 或 `CommitteeCreated` 时沿祖先链上溯）。理由：投影重建时如果数据已含环，重建会死循环或得到错误结果，因此在源头拒绝比事后修复更可靠。

同时投影重建时**也要**检测一次（防御性），发现环则报错而不是静默截断。

---

## 9. 事件目录

POC-02 最小事件集。全部写入单流 `org`。

| 事件 | 语义 | 必需字段 | 状态转换 |
|---|---|---|---|
| `PrincipalRegistered` | 注册一个行动主体 | `principalId`, `kind`, `displayName` | 无 → `registered` |
| `CommitteeCreated` | 设立委员会 | `committeeId`, `name`, `parentCommitteeId` | 无 → `active` |
| `CommitteeParentChanged` | 改组父级 | `committeeId`, `parentCommitteeId`（新值） | `active` → `active` |
| `CommitteeArchived` | 归档委员会 | `committeeId` | `active` → `archived` |
| `MembershipGranted` | 授予成员资格 | `membershipId`, `principalId`, `committeeId` | 无 → `active` |
| `MembershipRevoked` | 撤销成员资格 | `membershipId`, `reason` | `active` → `revoked` |
| `RoleDefined` | 定义职务 | `roleDefinitionId`, `committeeId`, `name`, `scope` | 无 → `defined` |
| `RoleAssigned` | 任命职务 | `roleAssignmentId`, `membershipId`, `roleDefinitionId`, `assignedBy` | 无 → `active` |
| `RoleAssignmentRevoked` | 撤销任命 | `roleAssignmentId`, `reason` | `active` → `revoked` |

### 9.1 为什么不设 `EntityUpdated`

`EntityUpdated` 会把「改组父级」「改名」「改状态」混成一件事，导致：

- 无法对单类变更做不变量校验（改父级要查环，改名不用）。
- 无法在审计里区分「组织调整」与「笔误修正」。
- 事件语义随 payload 字段漂移，长期变成万能补丁。

因此每个有明确组织含义的变更都是独立事件。

### 9.2 POC-01 事件的处理

POC-01 的 `PrincipalRegistered` / `CommitteeCreated` / `MembershipGranted` 与本文同名同义，可直接沿用。差异：

- POC-01 的 `MembershipGranted` payload 带 `role` 字段（早期简化）。POC-02 移除该字段，职务改由 `RoleAssigned` 表达。
- 迁移策略：POC-02 实现时，若遇到带 `role` 的历史事件，投影按「先建 Membership，再补一条隐含 RoleAssignment」处理，并在文档记录这条兼容规则。

### 9.3 待决

| 问题 | 为什么需要你定 |
|---|---|
| 是否需要 `PrincipalRenamed` | 改名是否算组织事实 |
| 是否需要 `RoleDefinitionArchived` | 职务定义能否被撤销 |
| 委员会改名是否需要独立事件 | 与 `CommitteeParentChanged` 分开还是合并 |

---

## 10. 验收场景（可自动化测试）

以下全部使用**合成数据**，不得初始化真实中央委员会、不得创建真实委员。

| 编号 | 场景 | 期望结果 |
|---|---|---|
| S1 | 创建中央委员会（`parentCommitteeId=null`） | 成功，`status=active` |
| S2 | 创建下级委员会（指向 S1） | 成功，父级正确 |
| S3 | 尝试让委员会成为自己的父级 | 拒绝，`ORG_COMMITTEE_SELF_PARENT` |
| S4 | 尝试建立 A→B→A 循环 | 拒绝，`ORG_COMMITTEE_CYCLE` |
| S5 | 创建多个合成 Principal（`agent` / `service`） | 成功，各自唯一 |
| S6 | 同一 Principal 加入两个不同委员会 | 成功，两条独立 Membership |
| S7 | 同一 Principal 在两个委员会担任不同职务 | 成功，两条独立 RoleAssignment |
| S8 | 任命一个非成员为某委员会职务 | 拒绝，`ORG_ROLE_ASSIGNMENT_REQUIRES_MEMBERSHIP` |
| S9 | 撤销成员关系 | 成功，`status=revoked`，历史保留 |
| S10 | 撤销后重新加入 | 成功，产生**新的** `membershipId`，旧记录仍在 |
| S11 | 撤销成员资格后处理其有效职务 | 按 INV-10 选定方案；**待决** |
| S12 | 重建 Projection | 结果与重建前完全一致 |
| S13 | 备份后恢复，检查组织结构 | 委员会层级、成员、任命全部一致 |
| S14 | 同一 Principal 在同一委员会重复加入 | 拒绝，`ORG_MEMBERSHIP_ALREADY_ACTIVE` |
| S15 | 向已归档委员会添加成员 | 拒绝，`ORG_COMMITTEE_ARCHIVED` |
| S16 | 用已归档委员会作为新委员会父级 | 拒绝，`ORG_COMMITTEE_ARCHIVED` |
| S17 | 同一委员会定义同名职务 | 拒绝，`ORG_ROLE_NAME_DUPLICATE` |
| S18 | 用其它委员会的 RoleDefinition 任命 | 拒绝，`ORG_ROLE_COMMITTEE_MISMATCH` |

### 10.1 错误码约定

沿用 POC-01 风格：`ORG_<DOMAIN>_<CONDITION>`。POC-02 新增的错误码应在实现时集中定义，不得散落在各处字符串里。

---

## 11. 投影设计（POC-02）

在 POC-01 三张投影表基础上扩展：

| 表 | 变化 |
|---|---|
| `org_projection_principal` | 增加 `kind` 约束校验（`user-root`/`agent`/`service`） |
| `org_projection_committee` | 增加 `status`、`charter_revision_ref` |
| `org_projection_membership` | **移除 `role` 列**，增加 `status` |
| `org_projection_role_definition` | 新增：`role_definition_id`, `committee_id`, `name`, `scope` |
| `org_projection_role_assignment` | 新增：`role_assignment_id`, `membership_id`, `role_definition_id`, `assigned_by`, `status` |

**投影必须支持从零重建**，包括环检测。重建时的环检测是防御性的：正常写入路径已经拒绝环，重建时若发现环，说明数据被绕过写入过，应报错而不是继续。

---

## 12. POC-02 明确不做的事

- 不实现 Root 凭据与登录。
- 不创建真实中央委员会，不任命真实委员。
- 不做授权判定（Mandate / Tool Gateway）。
- 不做会议、提案、表决、决议。
- 不做界面。
- 不做 `charterRevisionRef` 指向的章程内容。
- 不做多流、跨流事务、分布式顺序。
- 不做职务权限继承。

---

## 13. 需要用户决定的事项汇总

| 编号 | 事项 | 影响 |
|---|---|---|
| D-1 | Root Principal 是否显式注册、是否可改名 | 根身份连续性 |
| D-2 | 是否保留「委员档案」作为跨委员会个人属性 | 记忆分域设计 |
| D-3 | 归档委员会是否保留历史成员与任命 | 历史完整性 |
| D-4 | 是否允许合并委员会 | 改组语义 |
| D-5 | 中央委员会是否唯一 | 组织形态 |
| D-6 | 委员会层级深度是否设上限 | 遍历与展示 |
| D-7 | 成员关系是否支持有效期与自动到期 | 是否需要定时任务 |
| D-8 | **撤销成员时职务是级联撤销还是挂起**（INV-10） | 不变量与重新任命流程 |
| D-9 | 是否允许代理任命 | 任命模型复杂度 |
| D-10 | 同一人能否在同一委员会担任多个职务 | 一人多职 |
| D-11 | 职务是否允许跨委员会复用 | 是否引入职务模板 |
| D-12 | 职务是否可有层级继承 | `scope` 是否够用 |
| D-13 | 是否需要委员会改名、Principal 改名事件 | 事件目录 |
| D-14 | 职务定义能否被撤销 | 事件目录 |

**在你对 D-8 作出决定前，POC-02 不应开始实现**——它是唯一会改变核心不变量的选择，其余多数只影响事件目录大小或后续扩展。

---

## 14. 建议的 POC-02 实施顺序（待批准）

1. Schema v3 迁移：扩展投影表、移除 membership.role。
2. 事件处理：新增 6 类事件（Committee 父级/归档、Membership 撤销、Role 定义/任命/撤销）。
3. 不变量校验：环检测、成员存在性、跨委员会一致性。
4. 投影重建：含防御性环检测。
5. 测试：S1–S18 全部覆盖。
6. 文档：更新路线图与 POC-02 报告。

**不包含**授权、会议、Runtime、界面。

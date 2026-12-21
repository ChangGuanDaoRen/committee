# POC-02：组织领域内核

> 日期：2026-12-21
> 阶段：POC-02（Organization Domain Core）
> 基线：`f05ee4910d5c292ab424f2ebc8ecd9b1e3f9d5f7`（POC-01.1）
> 结论：**五类组织实体、九类事件、级联撤销、原子批量追加、v3 迁移与历史兼容均已实现并通过测试。总测试 180 项全部通过（存储 77 + 领域 103）。**
> 边界：这是组织领域模型的技术实现，**不代表真实组织已成立，也没有任何真实 Root 认证**。

---

## 1. 本轮做了什么

在 POC-01.1 的存储层之上，实现最小组织领域内核：

| 能力 | 状态 |
|---|---|
| Principal（三种类型，Root 唯一性） | 已实现、已测试 |
| Committee（父子、环检测、归档、唯一顶级） | 已实现、已测试 |
| Membership（独立有效期、退出重加入新 id、无 role 字段） | 已实现、已测试 |
| RoleDefinition（委员会内唯一名称、scope 分类） | 已实现、已测试 |
| RoleAssignment（须有有效成员关系、同委员会、不可重复） | 已实现、已测试 |
| 级联撤销（撤成员 → 撤其全部有效职务） | 已实现、已测试 |
| 原子批量事件追加 `appendEvents` | 已实现、已测试 |
| 数据库 v1/v2 → v3 迁移 | 已实现、已测试 |
| 历史 `MembershipGranted.role` 兼容 | 已实现、已测试 |
| Projection 五类实体重建 | 已实现、已测试 |
| 领域服务与持久化分离 | 已实现 |
| 组织不变量自检 | 已实现、已测试 |

---

## 2. 领域模型

### 2.1 Principal

| 字段 | 说明 |
|---|---|
| `principalId` | 全局唯一，创建后不变 |
| `kind` | `user-root` / `agent` / `service` |
| `displayName` | 非空字符串 |
| `registeredAt` | 系统生成 |

约束：

- `principalId` 全局唯一（主键）。
- `kind` 只能是三种之一（数据库 CHECK + 领域校验）。
- **全组织最多一个 `user-root`**（数据库部分唯一索引 + 领域明确错误码）。
- 同一 Principal 可加入多个委员会。
- Principal 身份不依赖是否担任职务。

**关于 `user-root` 的边界**：本轮只把它当领域类型与合成测试数据。**没有实现 Root 注册、认证、凭据或 Bootstrap。** 代码中不存在任何「凭某字段即可声明自己是根」的路径；`user-root` 的唯一性由数据结构保证，不由身份认证保证。POC-03 之前不能把它当真实根。

### 2.2 Member：不作为独立实体

Member 是**读模型**：

```text
Member(视图) = Principal + Membership(+ RoleAssignment)
```

`listCommitteeMembers(committeeId)` 返回的就是这个组合，不是一张表。

理由（与设计文档一致）：

1. Member 没有独立生命周期（诞生＝加入，结束＝撤销）。
2. Member 没有独立属性（名字属 Principal，职务属 RoleAssignment）。
3. 独立实体会造成双写与长期不一致。

### 2.3 Committee

| 字段 | 说明 |
|---|---|
| `committeeId` | 全局唯一 |
| `name` | 非空 |
| `parentCommitteeId` | `null` = 顶级 |
| `status` | `active` / `archived` |
| `charterRevisionRef` | 恒为 `null`（只留引用位，未实现章程） |
| `createdAt` | 系统生成 |

规则（全部有测试）：

- 不能以自己为父级（`ORG_COMMITTEE_SELF_PARENT`）。
- 父级必须存在且 active。
- 层级不得成环（写入时检测，重建时防御性再检）。
- **最多一个 active 顶级委员会**（数据库表达式部分唯一索引 + 领域校验）。
- 归档后不能再接受成员、不能再定义/任命职务、不能再作为父级。
- 有 active 子委员会时不能归档（`ORG_COMMITTEE_HAS_ACTIVE_CHILDREN`）。
- 归档保留历史成员、职务与事件。
- 层级遍历用迭代实现，200 层不爆栈（C18 实测）。

### 2.4 Membership

| 字段 | 说明 |
|---|---|
| `membershipId` | 每次加入生成新的 |
| `principalId` | 指向存在的 Principal |
| `committeeId` | 指向存在且 active 的 Committee |
| `grantedAt` / `revokedAt` | |
| `status` | `active` / `revoked` |

- **不包含 `role` 字段**（POC-01 的旧列已在 v3 迁移中移除）。
- 同一 `(principalId, committeeId)` 同时最多一条 active（数据库部分唯一索引）。
- 撤销后重新加入产生新 `membershipId`，旧记录保留。
- 本阶段不支持自动到期、无 `suspended` 状态。

### 2.5 RoleDefinition

| 字段 | 说明 |
|---|---|
| `roleDefinitionId` | 全局唯一 |
| `committeeId` | 所属委员会 |
| `name` | 同委员会内唯一 |
| `scope` | `member` / `leadership`，**仅分类标签，不产生权限** |
| `definedAt` | |

- 不能跨委员会复用。
- 不支持职务继承、不支持删除职务定义。
- **职务定义不含任何权限字段**（R17 断言字段集合只有 5 个）。

### 2.6 RoleAssignment

| 字段 | 说明 |
|---|---|
| `roleAssignmentId` | 全局唯一 |
| `membershipId` | 必须指向 active 的 Membership |
| `roleDefinitionId` | 必须属于同一委员会 |
| `assignedBy` | 来源引用，**本阶段不验证其授权** |
| `assignedAt` / `revokedAt` / `status` | |

- 非成员（无 active Membership）不能被任命（`ORG_ROLE_ASSIGNMENT_REQUIRES_MEMBERSHIP`）。
- 跨委员会职务被拒绝（`ORG_ROLE_COMMITTEE_MISMATCH`）。
- 同一 `(membershipId, roleDefinitionId)` 同时最多一条 active。
- 一人可在同一委员会担任多个不同职务。
- 历史任命保留，撤销后重新任命产生新 id。

---

## 3. 核心不变量

| 编号 | 不变量 | 保证方式 |
|---|---|---|
| INV-1 | 不存在自我父级委员会 | 领域校验 |
| INV-2 | 委员会层级无环 | 写入校验 + 重建防御性检查 |
| INV-3 | 同一 Principal 可加入多个委员会 | 数据结构允许 |
| INV-4/5 | Membership 指向存在的 Principal 与 active Committee | 领域校验 + 外键 |
| INV-6/7 | RoleAssignment 指向存在的 Membership 与 RoleDefinition | 领域校验 + 外键 |
| INV-8 | RoleDefinition 必须属于同一委员会 | 领域校验 |
| INV-9 | 非成员不能被任命 | 领域校验 |
| INV-10 | 撤销成员时级联撤销其有效职务 | 领域服务，先撤职务后撤成员 |
| INV-11 | 历史任命不丢失 | 只改 status，不删记录 |
| INV-12 | 同一 (principal, committee) 最多一条 active Membership | 数据库部分唯一索引 |
| INV-13 | 同一 (membership, role) 最多一条 active Assignment | 数据库部分唯一索引 |
| INV-14 | 全组织最多一个 `user-root` | 数据库部分唯一索引 + 领域校验 |
| INV-15/16 | 归档委员会不接受新成员、不作父级 | 领域校验 |
| **INV-CORE** | **active RoleAssignment ⇒ active Membership** | 事件顺序保证 + 重放后断言 |

`INV-CORE` 是本阶段最重要的一条：`checkInvariants()` 会主动检查它，`rebuildProjection` 也会在重放后检查（PR10 测试构造了违反场景并确认能发现）。

---

## 4. 事件目录

全部写入单流 `org`。

| 事件 | schemaVersion | 语义 |
|---|---|---|
| `PrincipalRegistered` | 2 | 注册主体 |
| `CommitteeCreated` | 2 | 设立委员会 |
| `CommitteeParentChanged` | 2 | 改组父级 |
| `CommitteeArchived` | 2 | 归档委员会 |
| `MembershipGranted` | 2（旧为 1） | 授予成员资格 |
| `MembershipRevoked` | 2 | 撤销成员资格 |
| `RoleDefined` | 2 | 定义职务 |
| `RoleAssigned` | 2 | 任命职务 |
| `RoleAssignmentRevoked` | 2 | 撤销任命 |

**没有万能 `EntityUpdated`**：每类变更语义独立，便于做针对性不变量校验与审计区分。

事件字段严格校验（`src/domain/events.mjs`）：必填字段、枚举值、非空字符串，全部在写入前拒绝。`MembershipGranted` 在 v2 下**显式拒绝 `role` 字段**，防止新旧语义并存。

---

## 5. 原子批量事件追加

`store.appendEvents(events)`：

| 保证 | 实现 |
|---|---|
| 整批在一个事务 | `BEGIN IMMEDIATE` 包裹全部写入 |
| 任一失败整批回滚 | 事务内抛错即 ROLLBACK |
| 版本连续 | 事务内从当前版本递增分配 |
| 支持 expectedRevision | 整批共享一个基准，事务内校验 |
| 支持幂等 | 逐条按请求指纹判定 |
| 批内 eventId / 幂等键不得重复 | 进事务前预检 |
| 不能在回调中异步 | 复用 POC-01.1 的同步事务约束 |

`appendEvent` 现在内部复用批量实现，两条路径语义一致（B9 测试）。

**为什么必须原子**：撤销成员资格要同时产生「撤销 N 个职务 + 撤销成员」多条事件。若分成多次独立调用，中途失败会留下「职务已撤但成员还在」或反之的不一致状态。

---

## 6. 数据库迁移

| 版本 | 内容 |
|---|---|
| v1 | POC-01 原始结构（无 `request_hash`，membership 带 `role`） |
| v2 | POC-01.1（加 `request_hash`） |
| v3 | POC-02（五类投影，移除 `membership.role`） |

迁移机制：

- 版本号存 `PRAGMA user_version`，与事件 `schema_version` 独立。
- 显式迁移步骤（`src/persistence/migrations.mjs`），不用 `CREATE TABLE IF NOT EXISTS` 假装迁移。
- 迁移在事务内执行（SQLite DDL 可回滚，已实测）。
- 迁移后**自动重建投影**：结构变了，投影必须从事件重新算，不能修补。
- `user_version` 高于程序支持时拒绝打开（`ORG_DB_SCHEMA_TOO_NEW`）。

**v2→v3 的技术难点**：`org_projection_membership.role` 被表级 `UNIQUE(principal_id, committee_id, role)` 引用，SQLite 的 `ALTER TABLE ... DROP COLUMN` 会失败（实测报 `error in table ... after drop column`）。因此采用**重建表**：建新表 → 迁移数据 → 删旧表 → 改名。Principal 与 Committee 的 CHECK 约束同理需要重建。

---

## 7. 历史事件兼容

POC-01 的 `MembershipGranted` 可能带 `role`。

兼容策略：

| 要求 | 实现 |
|---|---|
| 旧事件可读取 | 事件表结构未破坏旧行 |
| 不修改旧 payload | 迁移只改结构，不碰 `payload_json` |
| 重建时兼容合法 role | `deriveLegacyRole()` 生成 RoleDefinition + RoleAssignment |
| 稳定 ID（不随机） | `deriveId('rd-legacy', committeeId, name)` 用 SHA-256 派生 |
| `assignedBy` 用原 actorRef | 直接取 `event.actorRef` |
| 异常 role 不静默忽略 | 空/非字符串 → `ORG_REPLAY_INVARIANT_VIOLATION` |
| 重建前后一致 | 稳定 ID 保证同一事件序列得到同一结果（G2 断言两次重建相同） |
| 新事件不再带 role | v2 校验显式拒绝 |

**兼容策略的局限（必须说明）**：

1. `scope` 由名称正则推断（`lead|chair|head|president|admin|secretary` → `leadership`，其余 → `member`）。这是**确定性的兼容规则，不是制度语义**。若历史 role 名称不符合该模式而被归为 `member`，是保守选择，不代表当时真实职务级别。
2. 派生 ID 与真实事件的 ID 空间不同（前缀 `rd-legacy-` / `ra-legacy-`），不会与后续新建的职务冲突。
3. 若同一委员会历史上出现同名 role 但语义不同，兼容层会把它们视为同一职务定义。这是旧数据信息不足导致的必然简化。

---

## 8. 领域服务接口

`createOrganizationService(store)` 返回：

| 分组 | 方法 |
|---|---|
| Principal | `registerPrincipal` / `getPrincipal` / `listPrincipals` |
| Committee | `createCommittee` / `changeCommitteeParent` / `archiveCommittee` / `getCommittee` / `listCommittees` / `getCommitteeTree` / `getCommitteeAncestors` / `getCommitteeSubtreeIds` |
| Membership | `grantMembership` / `revokeMembership` / `getMembership` / `listCommitteeMembers` / `listPrincipalMemberships` / `listMembershipHistory` |
| Role | `defineRole` / `assignRole` / `revokeRoleAssignment` / `listRoleDefinitions` / `listRoleAssignments` / `listPrincipalRoles` |
| 组织 | `getOrganizationOverview` / `checkInvariants` / `snapshot` |

所有写操作都记录 `actorRef`，但它**只是责任追溯，不代表已通过身份认证**。

**本阶段不做授权判断**：任何能调用这些 API 的代码都能执行操作。真正的权限门禁是 POC-03。

---

## 9. 目录结构

```text
src/
├── persistence/
│   ├── database-adapter.mjs   # 唯一接触 node:sqlite 的层
│   ├── canonical-json.mjs     # 严格 JSON 规范化
│   ├── schema.mjs             # 表结构、触发器、双版本常量
│   ├── migrations.mjs         # v1/v2 → v3 显式迁移
│   └── org-store.mjs          # 事件追加（含批量）、投影、重建、备份
├── domain/
│   ├── errors.mjs             # 集中错误码
│   ├── events.mjs             # 事件目录与 payload 校验
│   ├── invariants.mjs         # 组织不变量（纯函数）
│   ├── event-projector.mjs    # 事件→投影（写库版 + 内存版）
│   └── organization-service.mjs  # 领域服务
└── index.mjs                  # 对外入口 openCommittee()

tests/
├── persistence/               # 77 项（POC-01 / 01.1）
└── domain/                    # 103 项（POC-02）

scripts/
├── poc-01-demo.mjs
└── poc-02-demo.mjs
```

与任务书建议结构的差异：把 `principal-service` / `committee-service` / `membership-service` / `role-service` 合并为单个 `organization-service.mjs`，`queries.mjs` 的职责也并入其中。理由：本轮五个实体共享同一份快照与同一套不变量，拆成四个文件会产生大量互相 import 与重复的快照读取，反而更难读。等 POC-03 引入授权、POC-05 引入会议后再按真实边界拆。

---

## 10. 测试矩阵

命令：`npm test`（等价 `node --test`）

```
ℹ tests 180
ℹ pass 180
ℹ fail 0
ℹ skipped 0
```

| 文件 | 项数 | 覆盖 |
|---|---:|---|
| `tests/persistence/*`（7 个） | 77 | POC-01 / 01.1 全部存储契约 |
| `tests/domain/principal.test.mjs` | 9 | 三类型、重复、非法 kind、空名、Root 唯一、多委员会、重建保持 |
| `tests/domain/committee.test.mjs` | 18 | 顶级/下级/多级、唯一顶级、自我父级、2/3/4 节点环、改组、归档系列、环检测、200 层不爆栈 |
| `tests/domain/membership.test.mjs` | 13 | 加入/撤销/重复/重加入、历史、成员列表、重建、无 role 字段 |
| `tests/domain/role.test.mjs` | 17 | 定义/重名/跨委员会/非法 scope、任命/非成员/跨委员会/重复、一人多职、撤销、历史、无权限字段 |
| `tests/domain/cascade-revocation.test.mjs` | 10 | 单/多职务级联、多委员会隔离、重加入不恢复、中途失败回滚、幂等、事件顺序、归档级联、重建一致、并发竞争 |
| `tests/domain/batch-atomicity.test.mjs` | 12 | 版本连续、整批回滚、批内重复、幂等、指纹冲突、expectedRevision、语义一致、并发批量、备份恢复 |
| `tests/domain/migration.test.mjs` | 10 | v1→v3、v2→v3、旧 role 兼容、异常 role、混合重放、版本区分、未来版本拒绝、多次打开、inspect |
| `tests/domain/projection-rebuild.test.mjs` | 14 | 五类实体、重复重建、多级关系、成员/职务历史、级联、清空恢复、改坏检测、备份恢复、防御性检查、空库、完整性、事实源、事件数不变 |

### 10.1 测试过程中发现的真实缺陷

本轮测试驱动发现并修复了 **3 个真实缺陷**：

1. **环检测完全失效**（严重）。`assertCanChangeParent` 解构的字段名是 `newParentCommitteeId`，而 `validatePayload` 返回的字段名是 `parentCommitteeId`，于是拿到 `undefined`，环检测被静默跳过——实测可以把 A 的父级设为 B、B 的父级设为 A，造成互相为父。
   修复：统一字段名。修复后 C7/C8/C9 通过。

2. **迁移后投影未重建**。v2→v3 重建了投影表，但没有从事件重放，导致迁移后主体/委员会/成员数为 0（数据看起来丢了）。
   修复：迁移后自动 `rebuildProjectionInternal`。修复后 G1/G9 通过。

3. **初始化顺序错误**。第一版修复把「重建投影」放在「补齐 v3 表结构」之前，重建时五类表还不存在，报 `no such table`。
   修复：先补结构，再重建。

另修正若干**测试自身的错误**（不是实现错误）：`streamId: undefined` 期望被拒绝（实际取默认值是有意行为）、跨委员会任命写在测试辅助里、P5/P9 建两个顶级委员会违反唯一性规则等。这些一律改测试，不改实现。

---

## 11. 演示

```bash
npm run poc02
```

21 步，覆盖：建库 → 注册主体 → 建三级委员会 → 环被拒 → 定义职务 → 加入多委员会 → 任命（含一人多职）→ 非成员任命被拒 → 跨委员会任命被拒 → 组织树 → 成员列表 → 跨委员会任职 → 撤销成员（级联 2 个职务）→ 其他委员会不受影响 → 重加入（新 id、无旧职务）→ 重建投影一致 → 有子委员会时归档被拒 → 先子后父归档 → 备份 → 恢复核对。

全程使用系统临时目录，结束自动清理，不接触任何真实数据。

---

## 12. 已知限制

1. **`node:sqlite` 仍是 Release Candidate**，适配层隔离，但需随 Node 升级维护。
2. **单流全局串行**：所有写入排同一流，事件量上去后吞吐受限。未做多流设计。
3. **无访问控制**：领域服务不做鉴权，能调用就能写。POC-03 必须补。
4. **无加密**：数据库明文。
5. **无事件 schema upcast 机制**：v1 与 v2 靠分支判断处理，没有通用升级路径。新增 v3 事件格式时需要手写兼容。
6. **`charterRevisionRef` 恒为 null**：只留引用位，章程未实现。
7. **归档委员会不级联归档子委员会**：必须先手动归档子委员会（这是有意设计，避免误伤）。
8. **不支持职务继承、职务删除、成员自动到期、`suspended` 状态、代理任命**：均为本轮明确不做。
9. **历史 role 兼容的 `scope` 推断是启发式**（见 §7 局限说明）。
10. **未验证**：万级事件重建性能、进程被 kill 后的 WAL 恢复、多进程并发、Windows 文件锁与杀毒软件交互。
11. **`assignedBy` 不验证授权**：可以写任意字符串。

---

## 13. 尚未实现的能力（明确不做）

- Root 认证、凭据、Bootstrap、Root Charter 激活。
- 真实中央委员会、真实委员、真实任命。
- Mandate、Delegation、Policy Engine、Tool Gateway。
- Meeting、Proposal、Vote、Decision、Minutes。
- Agent Runtime、模型调用、MCP、真实工具执行。
- 前端界面。
- central / my-agent 数据迁移。
- 多节点部署。

---

## 14. 复现方式

```bash
cd C:\committee
node --version              # 期望 v26.x
npm test                    # 180 项
npm run test:domain         # 103 项
npm run test:persistence    # 77 项
npm run poc02               # 21 步演示，自动清理
```

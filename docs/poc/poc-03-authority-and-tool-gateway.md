# POC-03：授权体系与 Tool Gateway 双门禁

> 日期：2026-12-21
> 阶段：POC-03（Authority & Secure Execution）
> 基线：`667342a3350f936aa0bf5ddc38040a3ca5478fc5`（POC-02）
> 结论：**Mandate、Delegation、可信身份上下文、默认拒绝的组织策略、独立技术门禁、统一 Tool Gateway、精确指纹审批、独立执行日志均已实现并通过测试。总测试 312 项全部通过。**
> 边界：这是安全边界的本地原型。**没有任何真实 Root 身份、真实凭据、真实工具、真实文件/进程/网络操作。**

---

## 1. 本阶段解决了什么问题

POC-02 的组织领域内核**不做任何鉴权**：任何能调用 API 的代码都能写组织事实。POC-03 补上两层门禁，并回答一个具体问题：

> 一个智能主体在什么条件下才允许通过统一入口执行一次有副作用的操作？

答案是四个条件同时成立：

```text
可信身份（ActorContext 由 Authenticator 签发）
&& 组织授权（有效 Mandate，覆盖 action + tool + resource + 风险）
&& 技术权限（工具已注册、参数合法、风险不降级、资源安全）
&& 必要审批（若风险要求，且票据绑定精确指纹、未过期、未消费）
```

任一侧拒绝，工具都不执行。这由 `gateway.invoke` 的单一执行路径保证，并有 17 项 Gateway 测试 + 2 项端到端测试断言「Adapter 未被调用」。

---

## 2. 新增的领域实体、事件与投影

### 2.1 Mandate

| 字段 | 语义 |
|---|---|
| `mandateId` | 全局唯一 |
| `issuerPrincipalId` | **由可信 ActorContext 强制注入**，不接受调用者传参 |
| `granteePrincipalId` | 被授权者 |
| `committeeId` | 授权所属委员会（精确匹配，不继承子委员会） |
| `membershipId` | 绑定具体 Membership，不是只绑 Principal |
| `basisRoleAssignmentId` | 可选，绑定具体职务；职务撤销则授权失效 |
| `actions` | 固定目录中的动作 ID，去重排序 |
| `toolIds` | 允许的工具 ID，可为空（纯组织授权） |
| `resourceScope` | `{resourceTypes, resourceIds, dataDomains}`，禁通配符 |
| `constraints` | `{maxRisk, maxInvocationMs, maxOutputBytes, networkAllowed}`，禁未知键 |
| `validFrom` / `expiresAt` | 必须有明确期限，普通授权上限 30 天 |
| `delegable` / `maxDelegationDepth` | 委派许可与剩余深度 |
| `parentMandateId` / `delegationId` | 授权链 |
| `status` | `active` / `revoked` |

**没有无限期普通授权**：续期靠签发新 Mandate，不改历史。

### 2.2 Delegation

`{delegationId, sourceMandateId, childMandateId, delegatorPrincipalId, delegateePrincipalId, depth, status, createdAt, revokedAt}`

委派必须同时产生一个**受限子 Mandate**——只记录「谁把权力给了谁」而不记录具体范围，等于没有授权模型。

### 2.3 事件（新增 4 类，事件 schema v3）

| 事件 | 语义 |
|---|---|
| `MandateIssued` | 签发授权 |
| `MandateRevoked` | 撤销授权 |
| `DelegationCreated` | 建立委派（与子 Mandate 同批提交） |
| `DelegationRevoked` | 撤销委派 |

### 2.4 投影（数据库 schema v4）

`org_projection_mandate`、`org_projection_delegation`，与 POC-02 的五类投影并列，可一起从事件重建。

---

## 3. 双门禁如何组合

```text
gateway.invoke(actorContext, invocationId, toolId, args, resource)
  │
  ├─ 1. 身份：assertTrustedActorContext（WeakSet 校验）
  ├─ 2. 幂等：同 invocationId 同指纹 → 返回既有结果；不同指纹 → 拒绝
  ├─ 3. Journal: InvocationReceived
  ├─ 4. 组织门禁 evaluateOrganizationPolicy
  │      └ deny → Journal Denied，返回 denied，不执行
  ├─ 5. 技术门禁 evaluateTechnicalPolicy
  │      └ deny → Journal Denied，返回 denied，不执行
  ├─ 6. 审批：需要时
  │      ├ 无票据 → Journal ApprovalRequested，返回 approval_pending，不执行
  │      └ 有票据 → 严格校验指纹/revision/policy/tool/version/invocation，失败即拒绝
  ├─ 7. Permit：内部签发（30s、一次性、不可伪造）
  ├─ 8. 消费 Permit + Journal PermitConsumed
  ├─ 9. 线性化点：Journal ExecutionStarted
  ├─ 10. 执行 Adapter
  └─ 11. Journal ExecutionSucceeded / ExecutionFailed
```

**两套门禁独立评估、独立记录**，不共享结论。

### 3.1 组织门禁检查项

1. Action 是否在固定目录（未知即拒绝）
2. 是否系统保护动作（一律拒绝）
3. Principal 是否存在
4. 是否存在 grantee 为该主体的 active Mandate
5. Mandate 是否覆盖该 action
6. 工具动作是否覆盖该 toolId
7. 工具动作的资源是否在 resourceScope 内
8. 风险是否在 constraints.maxRisk 内
9. 绑定的 Membership 是否 active
10. 所属 Committee 是否 active
11. 绑定的 RoleAssignment 是否 active
12. 整条父链是否有效（未撤销、未过期、未生效、链未断）

**组织/授权类动作不套用工具 resourceScope**：那会导致「授权了工具资源就不能管理组织」的荒谬结果；它们的边界由 committeeId 与委派不扩权规则负责。

### 3.2 技术门禁检查项

工具白名单 → 注册表存在/启用 → 版本匹配 → 参数 schema（含未声明参数）→ 资源标识（禁控制字符、`..`、绝对路径）→ action 与工具声明一致 → 风险不得降级 → 超时上限 → 审批规则（low 免审批，medium/high 必须审批，未知风险拒绝）。

---

## 4. Mandate / Delegation 如何防止扩权

`assertDelegationNarrowing` 逐条强制（共 18 条校验）：

| # | 约束 |
|---|---|
| 1 | 子 actions ⊆ 父 actions |
| 2 | 子 toolIds ⊆ 父 toolIds |
| 3 | 子 resourceScope 三个维度分别 ⊆ 父 |
| 4 | 子 maxRisk ≤ 父 maxRisk |
| 5 | 子 maxInvocationMs ≤ 父 |
| 6 | 子 maxOutputBytes ≤ 父 |
| 7 | 子 validFrom ≥ 父 validFrom |
| 8 | 子 expiresAt ≤ 父 expiresAt |
| 9 | 子 committeeId == 父 committeeId（禁跨委员会） |
| 10 | 父 delegable 必须为 true |
| 11 | 父 maxDelegationDepth > 0 |
| 12 | 实际深度 +1 ≤ 父 maxDelegationDepth |
| 13 | 子 maxDelegationDepth ≤ 父剩余额度 − 1 |
| 14 | 子 delegable 不得突破父的 delegable |
| 15 | 委派人必须是父 Mandate 的 grantee |
| 16 | 委派人 Membership 必须 active |
| 17 | 禁委派给自己 |
| 18 | 禁授权链成环 |

**委员会权限不继承**：本阶段精确匹配 `committeeId`，子委员会不自动获得父委员会权限。

### 4.1 级联撤销

| 场景 | 行为 |
|---|---|
| 撤销 Mandate | 全部后代 Mandate + 关联 Delegation 一起撤销，**按深度降序**提交 |
| 撤销 Delegation | 子 Mandate 及全部后代撤销，再撤销 Delegation |
| 撤销 Membership | 领域层先撤其 RoleAssignment，再撤 Membership；绑定该 Membership 的 Mandate 由授权链校验发现失效 |
| 归档 Committee | 先撤职务任命，再撤成员关系，最后归档；相关 Mandate 因 Committee 非 active 而失效 |

「按深度降序」保证任何时刻观察事件流都不会出现「父已撤而子仍 active」。

---

## 5. 身份认证与测试身份的隔离

| 项 | 实现 |
|---|---|
| 可信标记 | 模块私有 `WeakSet`；外部构造的同形对象不在集合内 → `AUTH_ACTOR_CONTEXT_FORGED` |
| 不可变 | 上下文对象 `Object.freeze` |
| 生产默认 | `UnavailableAuthenticator`，`authenticate/verify/revoke` 全部抛 `AUTH_AUTHENTICATOR_PRODUCTION_LOCKED` |
| 测试隔离 | `TestAuthenticator` 标注 `testOnly: true`；`openCommittee({mode:'production_locked'})` 注入它会被拒绝 |
| 模式切换 | 不能靠单个环境变量；必须显式传 `mode` + `testOnly` 认证器 |
| `user-root` 不是身份 | 数据库里有 `kind=user-root` 的 Principal，不能据此承认调用者；AC10 测试专门断言 |
| `actorRef` | 由上下文派生（`principal:<id>`），命令签名不接受 `actorRef` 参数 |
| `issuerPrincipalId` | 门禁强制用 `actorContext.principalId` 覆盖调用者传值；AC12 断言 |
| 凭据不入日志 | 上下文只含标识与时间；AC14 断言不含 password/token/secret/privateKey/apiKey |

### 5.1 Bootstrap 的鸡生蛋问题

首次注册 Principal 需要 Mandate，而 Mandate 需要先有 Principal/Committee。**没有**采用「第一个调用者自动是 Root」的后门。方案：

- 只允许 `test_only` 模式
- 只能用于**空组织**（已有数据即拒绝）
- 动作集合固定
- 每步写组织事件，`actorRef = bootstrap:test-only`，可审计
- 生产模式直接拒绝

这是 POC 的合成起点，**不是真实 Root Bootstrap**。

---

## 6. 审批指纹与重放防护

### 6.1 指纹构成

`requestFingerprintOf` 对以下字段做 SHA-256：

```text
principalId, membershipId, action, toolId, toolVersion, args, resource, riskLevel, dataDomains(排序)
```

审批票据额外绑定：`organizationRevision`、`policyVersion`、`invocationId`、`mandateIds`。

### 6.2 失效条件

| 变化 | 结果 |
|---|---|
| 参数变化 | 指纹不匹配 → 拒绝 |
| 工具版本变化 | toolVersion 不匹配 → 拒绝 |
| 授权链变化（mandateIds 变化） | 指纹变化 → 拒绝 |
| 组织版本变化 | organizationRevision 不匹配 → 拒绝 |
| 策略版本变化 | 拒绝 |
| 超过 5 分钟 | 拒绝 |
| 已消费 | 拒绝 |

### 6.3 重放防护

| 场景 | 行为 |
|---|---|
| 同 invocationId 同指纹 | 返回既有结果，`executed: false`，不重复调用 Adapter |
| 同 invocationId 不同指纹 | `INVOCATION_ID_CONFLICT`，拒绝 |
| Permit 重复使用 | Permit 在消费时从 WeakSet 删除，第二次不存在 |
| Permit 过期（30s） | 拒绝 |
| 已完成调用重试 | 返回既有审计结果 |

---

## 7. Tool Execution Journal 与 Org Store 的分离

| 维度 | Org Event Store | Tool Execution Journal |
|---|---|---|
| 物理 | `org.db` | `tool-journal.db`（独立文件） |
| 事件类型 | 9 类组织事件 + 4 类授权事件 | 10 类执行事件 |
| revision | 全局 stream revision | 自增 journal_seq |
| 投影 | 组织实体（7 类） | invocation 状态 |
| 重建 | 从 org_event 重放 | 从 tool_journal_event 重放 |
| 不变量 | 组织规则 + 授权链 | 状态转换合法性 |

**工具执行不写入组织事件流**：GW16 断言执行前后 org_event 数量不变；E2E 断言组织事件类型集合不含 `ExecutionStarted` 等。

### 7.1 并发线性化点

在「最终授权检查通过」之后、「执行开始」之前写 `ExecutionStarted`。这是唯一的 invocation 接受点：

- 一旦 `started`，之后发生的撤销**不抹掉已发生的历史**
- 但后续新调用立即失效
- `started` 状态下再次请求同 invocationId 返回「不自动重试」（避免重复副作用）

**本阶段只支持单进程、模拟工具**。这不是跨进程生产级安全保证。

---

## 8. 迁移策略

| 版本 | 内容 |
|---|---|
| DB v1→v2 | 事件表加 `request_hash`（POC-01.1） |
| DB v2→v3 | 五类投影、移除 `membership.role`（POC-02） |
| DB v3→v4 | 新增 Mandate / Delegation 投影（POC-03，纯新增） |
| Event v1 | POC-01 遗留（`MembershipGranted` 允许 `role`） |
| Event v2 | POC-02（拒绝 `role`） |
| Event v3 | POC-03（新增 4 类授权事件） |

- 迁移显式声明、事务内执行、失败整体回滚
- 迁移后自动重建投影
- 历史事件 payload 不改写
- 高于程序支持的 `user_version` 拒绝打开（`ORG_DB_SCHEMA_TOO_NEW`）

---

## 9. 测试结果

命令与真实读数见实施报告末尾。分布：

| 套件 | 项数 |
|---|---:|
| `tests/persistence/` | 77 |
| `tests/domain/` | 110 |
| `tests/authorization/` | 74 |
| `tests/gateway/` | 51 |
| **合计** | **312** |

---

## 10. 已知缺陷与未覆盖威胁

### 10.1 明确不覆盖（必须如实说明）

1. **进程内恶意代码**：同 Node 进程里有任意代码执行权的模块可以 `import` 内部模块直接绕过 `commands`/`gateway`，或调用 `issueActorContext` 自签身份。本阶段的 `WeakSet` 只防「通过公开 API 伪造对象」，不是进程内沙箱。
2. **文件级篡改**：拥有数据库文件写权限者可绕过 SQLite 改历史。触发器只挡 SQL 层。
3. **真实身份**：没有真实 Root 凭据、没有多因素、没有会话管理、没有凭据轮换。
4. **跨进程/跨节点**：单进程单写者；无分布式锁、无多节点一致性。
5. **真实工具隔离**：全部是模拟工具；没有沙箱、没有 seccomp、没有容器边界。
6. **审批的真实人工认证**：`TestApprovalProvider` 只是测试替身，没有验证审批人身份。
7. **时间攻击**：`now` 可注入，生产时钟回拨未处理。
8. **侧信道**：错误信息可能泄露「某 Mandate 是否存在」，未做统一化。

### 10.2 已知限制

1. `node:sqlite` 仍是 Release Candidate。
2. 单流全局串行写入。
3. 无加密、无静态加密密钥管理。
4. 事件 schema 无通用 upcast 机制（v1/v2/v3 靠分支判断）。
5. 授权链深度遍历未设硬上限（有环检测，但超深链性能未测）。
6. Journal 的 `InvocationReceived` 会被写入两次（一次空 mandateIds，一次补记），这是为可审计性做的取舍，代价是事件数略多。

### 10.2.1 验收阶段追加修复的两个 fail-open（权限绕过）

补齐任务书测试矩阵时，又发现两个真实的 fail-open。二者都不是理论问题，
都可用几行代码复现为「越权成功」。

**（1）`resourceScope` 匹配被 `resource` 缺失绕过（严重）**

`resourceMatches` 把 `resource.type !== undefined` 当作检查的前置条件：

```js
if (types.length > 0 && resource.type !== undefined) { ... }
if (ids.length > 0 && resource.id !== undefined) { ... }
```

于是请求方传 `resource = null` 或 `resource = {}` 时，两项检查被整体跳过。
实测一条 `resourceIds: ['doc-1']` 的授权可以访问任意资源：

| 请求 resource | 修复前 | 修复后 |
|---|---|---|
| `null` | succeeded | denied |
| `{}` | succeeded | denied |
| `{type:'demo'}` | succeeded（未校验 id） | denied |
| `{id:'doc-1'}` | succeeded（未校验 type） | denied |
| `{type:'demo', id:'doc-1'}` | succeeded | succeeded |
| `{type:'other', id:'doc-9'}` | denied | denied |

修复：授权声明了任一维度后，请求必须显式提供对应字段才能证明匹配；
缺字段即视为无法证明，拒绝。`UNKNOWN_RESOURCE` 错误码此前定义了但从未使用，
现在由技术门禁使用。

**（2）技术门禁不校验资源类型**

工具只声明 `argsSchema`，没有声明允许的 `resourceTypes`，因此
`resource={type:'unknown-type'}` 或 `resource=null` 都能通过技术门禁。

修复：工具注册表增加 `resourceTypes` 声明（默认 `['demo']`，本阶段唯一合成资源域）；
`validateInvocation` 在声明后要求请求显式提供匹配类型，缺 resource 或缺 type
一律返回 `AUTH_UNKNOWN_RESOURCE`。

这两个修复同时暴露了旧测试的问题：`issueToolMandate` 默认声明
`dataDomains: ['internal']`，而测试请求从不携带 `dataDomains` —— 它们此前
正是靠 fail-open 才通过。修正为默认不限制数据域，数据域边界改由
`SG8` 显式声明后测试（缺字段拒绝 / 范围内允许 / 范围外拒绝）。

### 10.3 测试驱动发现并修复的 7 个真实缺陷

1. **审批后重试永远停在 pending**：幂等分支把带 `approvalId` 的重试当成 pending 直接返回，审批永远无法被消费。
2. **同 invocationId 不同参数未被拒绝**：指纹冲突判定依赖 journal 投影里为空的 `requestFingerprint`。
3. **授权类动作被错误套用工具 resourceScope**：导致「授权了工具就不能管理组织」。
4. **委派不扩权检查失效**：`assertDelegationNarrowing` 用数据库行字段名（snake_case）读取已解析对象（camelCase），跨委员会与时间越界检查形同虚设。
5. **系统保护动作错误码含糊**：先命中「未知 action」而非 `SYSTEM_GUARDED_ACTION`。
6. **重建前后 deepEqual 失败**：Mandate 的 JSON 列用 `JSON.stringify` 存储，键序不稳定；改 canonical JSON。
7. **执行日志缺授权链**：`InvocationReceived` 未记录 `mandateIds`，无法追溯是哪条授权允许了这次执行。

---

## 11. 本阶段刻意没有实现

- 真实 Root 身份、凭据、Bootstrap、Root Charter 激活
- 真实中央委员会、真实委员、真实任命
- Mandate 的自动续期、定期过期清理任务
- 会议、表决、Proposal、Decision
- Agent Runtime、模型调用、MCP、真实工具执行
- 前端 / HTTP Server
- `C:\central` 与 `C:\tools\my-agent` 的数据迁移
- OPA / Cedar / OpenFGA / Temporal / Restate / DBOS 等外部依赖

---

## 12. 进入 POC-04 之前还需要什么

1. **真实 Root 方案需用户确认**：凭据形态（本地文件 / OS 密钥库 / 硬件）、Bootstrap 流程、根保留事项清单。这些属于治理意志，不能由实现者代替决定。
2. **Mandate 的授权来源清单需用户确认**：目前只有「Root 签发」与「委派」两种来源。是否允许「委员会决议签发」需要 POC-05 的会议制度先定。
3. **Runtime Adapter 边界**：POC-04 要接真实 Runtime，必须先定义 `RuntimeAdapter` 合同，并明确「Runtime 不得绕过 Tool Gateway」的技术手段（进程边界 + 只暴露 Gateway 的 RPC）。
4. **审批人身份**：真实审批需要可验证的审批人身份，这依赖第 1 项。

---

## 13. 复现方式

```bash
cd C:\committee
node --version              # 期望 v26.x
npm test                    # 312 项
npm run test:authorization  # 74 项
npm run test:gateway        # 51 项
npm run poc03               # 21 步演示，自动清理
```

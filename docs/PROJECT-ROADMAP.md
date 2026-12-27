# Committee 项目路线图

> 更新：2026-12-21
> 本文件只写路线与状态，不写研究结论。研究结论见 `docs/research/`。

## 一、状态口径

| 标记 | 含义 |
|---|---|
| **已完成** | 已实现并有可复核证据（测试、读数、文档） |
| **正在实施** | 已开工，尚未达到验收标准 |
| **待批准** | 方案已提出，需要用户决定后才能开工 |
| **待验证** | 方向明确，但关键假设尚未用实验证明 |
| **需用户决定** | 属于意图、制度或授权边界，不能由我单方面确定 |

## 二、阶段总表

| 阶段 | 主要目标 | 状态 |
|---|---|---|
| 研究阶段 | 总体架构、组织模型、前人工作研究 | **已完成第一轮** |
| POC-01 | Org Store、事务、事件、Projection、恢复 | **已完成初版** |
| POC-01.1 | 存储契约加固 | **已完成** |
| POC-01.2 | 快照与 revision 一致性修复 | **已完成** |
| POC-02 | 最小组织实体（Organization Domain Core） | **已完成** |
| POC-03 | 授权与 Tool Gateway 双门禁 | **已完成** |
| POC-04 | Runtime Adapter 与 my-agent 受控接入（历史，已由 POC-12.3 退役） | **历史** |
| POC-05 | 治理内核：Meeting / Proposal / Vote / Decision / Minutes | **已完成** |
| POC-06 | 本地控制台、知识档案与旧项目 dry-run 迁移 | **已完成** |
| POC-07 | 安全边界加固、Sandbox、加密、Posture | **已完成** |
| POC-08 | 持久化密钥、Passkey、统一备份、审批门禁、Security Center | **已完成** |
| POC-09 | 原子 Outbox、Docker Worker、Apply Restore、完整性审计、Operations | **已完成** |
| POC-10 | Obsidian 官方 CLI、多 Vault 知识来源、Agent 知识工具、单实例锁 | **已实现，待验收** |
| POC-11 | CLI 调度/缓存、Knowledge Graph、Portable Profile、WorkPackage、多主体隔离、Windows 原生预研 | **已实现，待验收** |
| POC-11.1 | 显式来源授权、跨 Store 对账与完整性、Graph partial、Profile 加固、AppContainer 实测、CI 修复 | **已实现，待验收** |
| POC-11.2 | Windows 启动器安全加固、证据链状态、对账 Fail-Closed、Mandate 并集、Vault/项目元数据过滤 | **已实现，待验收** |
| POC-12 | Windows AppContainer Runtime 接入、Host Model Broker、Bridge model 协议、Tool Gateway 闭环、Artifact/Review、取消/未知语义 | **已实现，待验收** |
| POC-12.1 | RunExecutionControl、真实取消/超时清理、可信启动证明/HMAC 证据、Usage Ledger、Provider SSRF、Tool 可信参数、WorkPackage Criteria/Saga、Engine Bundle | **已实现，待验收** |
| POC-12.2 | Parent 取消状态机、两阶段终止与 Artifact 收集、Model 请求幂等、Bridge fail-closed、Criteria 真实验证、Evidence 验证级别拆分 | **已实现，待验收** |
| POC-12.3 | Committee Native Agent Engine、Runtime Supervisor 持久化、旧 my-agent 退役、Worker Token/Job 独立验证、Independent Review | **已实现，待验收** |
| POC-12.4 | Parent-owned Agent Context、Model/Tool Invocation 事实、Checkpoint 恢复、原子 Admission/Dispatch Claim、WorkPackage Evidence Snapshot、Engine Bundle 白名单 | **已实现，待验收** |
| POC-12.5 | Context 身份绑定与 fail-closed、Request ID 事务内冲突、Outbox Dispatch 不变量、Checkpoint v3 Action 持久化与跨进程恢复、异步 Evidence Finalization | **已实现，待验收** |
| POC-12.6 | Session 访问控制、Parent-Owned Restore、Deadline/Budget 连续性、Action Snapshot 绑定、Evidence 事务一致性与 Readiness 证明来源 | **已实现，待验收** |
| POC-12.7 | Session 内容独立授权、范围 Integrity、Run Deadline 持久化、Model Turn 证据不可变性与 Evidence 完整性/稳定 Hash | **已实现，待验收** |
| POC-12.8 | Model/Usage Ledger/Session 逐请求对账、Tool Result Hash/Ref 绑定、Session Integrity 深层校验与 Deadline 诊断 | **已实现，待验收** |
| POC-12.9 | 三事实源 fail-closed、请求级 Usage、按 Request ID 绑定 Provider、多 Run 聚合与 Integrity 必需引用 | **已实现，待验收** |
| POC-13 | 委员会组织模型实体化：Agenda/AgendaItem/Resolution、Role 语义键与 Chair≠Authority、议程冻结绑定、Resolution→Mandate、Minutes/WorkPackage 组织关联、Overview 与完整性审计 | **POC-13.2 审计 fail-closed 收尾后待验收** |

## 三、逐阶段说明

### 研究阶段 —— 已完成第一轮

已交付：

- 前人工作与项目对比主报告（含源码级审查、许可证、成熟度、能力矩阵）。
- 20 条 TDR 草案。
- 推荐架构：自研组织治理内核 + 统一 Runtime Adapter + 选择性外部组件。

**边界**：TDR 是建议，不是已批准制度。推荐架构已作为研究结论，但具体实施范围仍需逐阶段批准。

### POC-01 —— 已完成初版

目标：证明组织数据能可靠保存、更新、恢复、重建。

已交付：

- 事件只追加、投影同事务、幂等、版本冲突、投影重建、完整性、备份恢复。
- 31 项测试通过（初版）。

产出：`src/persistence/`、`tests/persistence/`、`docs/poc/poc-01-org-store.md`。

### POC-01.1 —— 已完成，待审阅

目标：不推翻初版，只做有明确范围的存储契约加固。

已修复（均有复现读数与测试）：

1. 不再对外暴露原始数据库连接。
2. 加数据库触发器，阻断对 `org_event` 的 UPDATE/DELETE。
3. 幂等改为完整请求指纹（streamId + eventType + payload + actorRef），时间戳不参与。
4. JSON 规范化改为严格子集，拒绝 undefined 数组元素、function、symbol、bigint、循环引用、非普通对象、NaN/Infinity。
5. 单流契约落地：只接受 `org`。
6. 数据库版本（`PRAGMA user_version`）与事件版本分离，显式迁移，过高版本拒绝打开。
7. 事务明确拒绝异步回调，避免「先提交再 await」。
8. 新增 worker_threads + 屏障的真并发版本竞争测试（L1–L4）。

测试从 31 项增至 **77 项，全部通过**。

已知边界：只追加保护只挡 SQL 层，不防文件级篡改（已实测记录）。

### POC-01.2 —— 已完成

POC-03 前置修复：领域服务原先分两步读状态（readProjection 再 currentRevision），
中间若有别人提交，就会用旧快照的判断结果配新 revision 提交，版本校验形同虚设。

修复：新增 `store.readSnapshot()` 在单一读事务内取全部投影与 revision；
所有领域写命令改用同一快照的 revision 提交。

验证：7 项一致性测试（`tests/domain/snapshot-consistency.test.mjs`）。

### POC-02 —— 已实现，待验收

目标：在 Org Store 之上建立最小组织实体，验证「组织事实能表达制度结构」。

已实现（均有测试）：

- **Principal**：三类型（`user-root` / `agent` / `service`），全组织最多一个 `user-root`。
- **Committee**：父子关系、环检测（迭代）、最多一个 active 顶级、归档前置条件、归档级联撤销。
- **Membership**：独立有效期、退出重加入生成新 id、**不承载 Role**。
- **RoleDefinition**：委员会内唯一名称、`scope` 仅分类标签（无权限）。
- **RoleAssignment**：须有 active Membership、须同委员会、不可重复、历史保留。
- **级联撤销**（D-8 已定）：撤成员时先撤其全部 active 职务，再撤成员，同一事务。
- **原子批量追加** `appendEvents`：整批回滚、版本连续、幂等、批内标识不得重复。
- **数据库 v1/v2 → v3 迁移**：显式迁移、重建表移除 `membership.role`、迁移后自动重建投影。
- **历史 `role` 兼容**：稳定派生 ID 生成 RoleDefinition + RoleAssignment，异常值报错不静默。
- **五类实体 Projection 重建**，含防御性环检测与级联不变量检查。

测试：180 项全部通过（存储 77 + 领域 103）。

测试驱动发现并修复 3 个真实缺陷：环检测因字段名不匹配而完全失效；迁移后投影未重建导致数据看似丢失；初始化顺序错误导致重建时表不存在。

**未验收原因**：需你审阅实施报告 `docs/poc/poc-02-domain-core.md` 后才能标记完成。

**本阶段不做**：Root 认证、真实组织、授权、会议、Runtime、界面、数据迁移。

### POC-04 —— 已完成

目标：验证「组织授权 → Runtime 门禁 → 受控执行 → 工具仍经 Gateway」这条完整链路，
并证明执行引擎可替换。

已实现（均有测试）：

- **Runtime Action Catalog**：7 个 `runtime.*` 动作 + 5 个系统保护动作（Adapter 管理）。
- **Runtime Adapter 合同**：11 个必需方法 + 可选 `resumeRun`；参数边界运行时检查。
- **Capability Manifest**：12 个能力三态；`unknown ≠ true`；原生能力声明 true 直接拒绝；
  `gatewayProxyOnly` 必须为 true。
- **Adapter Registry**：ID 唯一、Manifest 严格校验、身份核验。
- **Runtime Policy Gate**：与 Organization Gate 是 AND；异常不 fail-open。
- **独立 Run 事实域**：`runtime.db`，16 类事件、连续 sequence、只追加触发器、
  幂等、投影重建与一致性校验、Outbox、Artifact 元数据。
- **Run 状态机**：13 状态；禁止 `requested→running`、`running→failed`、
  `cancelling→cancelled`；`outcome_unknown` 是一等状态。
- **Run Proof**：32 字节随机、Parent 只存 hash、`timingSafeEqual`、一次性。
- **Artifact Store**：artifactId 白名单、路径越界检查、原子 rename、SHA-256 校验。
- **Fake Adapter**：完整合同参考实现（含 Resume），故障注入。
- **Committee Native Agent Engine**：`src/agent-engine/` 自有 Agent Loop，经 Host Model Broker 调模型、经 Tool Gateway 调工具；旧 my-agent Adapter 已退役（ADR-124）。
- **Bridge Protocol**：16 种消息、1MB 上限、严格校验、分片解码。
- **Gateway-only Tool Proxy**：Worker 工具请求 → Parent → Tool Gateway → 模拟工具。

关键证明（真实跨进程测试）：

```text
模型可见工具数量 === 1
模型可见工具名 === 'committee_tool_invoke'
无 read/write/edit/glob/find/grep/process_run/child_run/mcp__* 泄漏
工具调用确实经 Committee Tool Gateway 执行
```

测试：403 项全部通过（存储 77 + 领域 110 + 授权 90 + 网关 51 + Runtime 75）。

**未验收原因**：需你审阅实施报告与信任边界说明。

**本阶段不做**：真实 Root、真实模型、真实工具、OS 沙箱、会议、UI、旧项目迁移。

**重要限制**：Worker 是独立进程但**无 OS 级沙箱**。接入真实文件/Shell/MCP/网络工具前
必须先补隔离。

### POC-03 —— 已实现，待验收

目标：验证双门禁——组织授权与技术执行权限必须同时通过。

已实现（均有测试）：

- **Mandate**：完整字段、30 天期限上限、固定 action 目录、结构化 resourceScope 与 constraints。
- **Delegation**：18 条不扩权校验（子集、风险、时间、深度、委员会、自派、环）。
- **级联撤销**：父撤销 → 全部后代；委派撤销 → 子授权及后代；按深度降序提交。
- **可信身份**：`WeakSet` 标记的 ActorContext、`UnavailableAuthenticator` 生产锁定、`TestAuthenticator` 仅测试。
- **组织策略**：默认拒绝、纯函数确定性、不按职务名放行、异常不 fail-open。
- **技术门禁**：工具白名单、参数 schema、路径穿越、风险降级、超时、禁网络。
- **Tool Gateway**：双门禁 + 审批 + 一次性 Permit + 幂等 + 重放防护。
- **审批**：绑定精确指纹，参数/工具版本/授权链/组织版本变化即失效，5 分钟、一次性。
- **执行日志**：独立 SQLite 事实域，10 类事件，可重建，与 org_event 完全分离。
- **Bootstrap**：仅 test_only、仅空组织、动作集合固定、全程可审计。

测试：312 项全部通过（存储 77 + 领域 110 + 授权 74 + 网关 51）。

测试驱动发现并修复 9 个真实缺陷（含 2 个权限绕过 fail-open），详见 `docs/poc/poc-03-authority-and-tool-gateway.md` 第 10.3 节。

**未验收原因**：需你审阅实施报告与威胁模型。

**本阶段不做**：真实 Root、真实工具、真实文件/进程/网络、会议、Runtime、界面。

### POC-05 —— 已完成

目标：验证会议制度能确定性地产生决议与授权（POC-04 已把 Runtime 接入完成，
因此本阶段专注治理制度本身）。

已实现（均有测试）：

- **Meeting**：scheduled/open/closed/cancelled 状态机；开启时冻结选举人
  （Membership ID）并记 SHA-256 Hash。
- **Attendance**：独立事实；必须 open、同委员会、在冻结名单内、
  身份与 Membership 一致（不允许代签到）、不可重复。
- **Proposal**：submit/amend/withdraw/defer；revision 严格递增保留历史；
  表决开启后禁改禁撤；延期不等于否决；撤回不产生决议。
- **Vote**：open 冻结 eligible + attending；cast 校验出席与资格；
  **close 用纯函数从 VoteCast 事件重算票数**，不接受调用方传入 tally。
- **Decision**：由表决结果确定性生成；`VoteClosed` + `DecisionRecorded`
  同批原子提交；一提案一决议。
- **Minutes**：关会后起草、版本化、SHA-256 内容校验、批准后不可改、
  更正走新版本 + supersedes。
- **候选规则体系**：版本化、指纹化、只读注册表；`active` 一律拒绝注册。
- **Governance Policy Gate**：身份 + 组织授权 + Committee Scope 精确匹配。
- **Decision → Mandate 溯源**：13 项逐字段比对；`basisDecisionId` 写入
  Mandate 事件与投影；一决议一 Mandate（部分唯一索引）。

关键证明：

```text
候选规则状态 = candidate（不是 active）
平票不通过；弃权计入出席但不进赞成/反对分母
伪造 forCount=999 时结果仍由选票决定
rejected 决议不能签发 Mandate
篡改 actions 被拒
有「会议主席」职务但无 Mandate → 治理操作被拒
生产模式不装任何候选规则
```

测试：476 项全部通过（存储 77 + 领域 110 + 授权 90 + 网关 51 +
Runtime 75 + 治理 73）。

**未验收原因**：需你审阅实施报告与信任边界说明。

**候选规则未激活**：正式法定人数、通过门槛、弃权处理、平票规则、
秘密投票、代理投票等全部仍需你批准。当前规则只能以 `test_only` 使用。

**本阶段不做**：真实 Root、正式制度激活、秘密/代理投票、决议撤销制度、
会议 UI、真实模型与真实工具。

### POC-06 —— 已完成

目标：让 Committee 第一次成为一个可通过本地控制台操作、能严格管理知识归属、
能保持组织事实权威、能安全盘点旧项目而不破坏旧项目的系统。

已实现（均有测试）：

- **本地控制台**：8 个视图（Dashboard / Organization / Authorization /
  Governance / Runtime / Knowledge / Migration / System）、22 个 API 端点、
  原生 ESM + 原生 CSS、零第三方依赖。
- **Server 安全**：只绑 loopback、Host 校验、Origin/CSRF 双校验、
  HttpOnly + SameSite=Strict Cookie、1MB Body 上限、Rate Limit、
  CSP 全 `'self'`、无 CORS、错误脱敏。
- **六类知识域**：personal_private / member_memory / role_memory /
  committee_knowledge / official_archive / execution_trace；
  独立 `knowledge.db` + 内容寻址 Blob；版本化；SHA-256 校验；
  投影重建；备份含 Blob 与 manifest。
- **知识访问控制**：Mandate AND 归属 AND 分类 AND 源授权；
  RoleAssignment 只作附加资格；搜索逐项过滤，不泄漏总数。
- **旧项目盘点**：metadata-only 扫描器（不读内容）、
  Symlink/Junction 防护、凭据排除、深度/数量/大小上限、
  central 9 类分类（全部需人工确认）、my-agent 9 项资产映射、
  dry-run 计划、`executeImport()` 永远拒绝。
- **官方档案引用**：只存 sourceRef + sourceHash，不复制权威文本，
  读取时重新校验源对象。

关键证明：

```text
未登录访问受保护接口 → 401
缺 CSRF → 403；外部 Host → 400；外部 Origin → 403
body 里的 principalId 不被采纳
搜索只返回有权项；他人私有知识 returned=0
迁移报告 contentRead=false，导入被拒 MIGRATION_IMPORT_NOT_IMPLEMENTED
Org 与 Knowledge 投影重建后各自一致
production_locked 无 Demo 身份、无 Adapter、无候选规则
```

测试：570 项全部通过（存储 77 + 领域 110 + 授权 90 + 网关 51 +
Runtime 75 + 治理 73 + 知识 29 + 迁移 24 + Server 24 + UI 17）。

**未验收原因**：需你审阅实施报告与两份安全文档。

**本阶段不做**：真实 Root、正式制度激活、真实数据导入、知识库加密、
TLS、Worker OS 沙箱、真实模型与真实工具。

### POC-07 —— 已完成

目标：把 Committee 从「具备完整组织功能的本地原型」推进为
「具备可验证安全边界的单机系统」。

已实现：

- **API 边界修复**：Server 零 `__internal`，全部走 Query Facade；
  读取需显式 Mandate + Membership 双条件；Runtime/Execution 独立门禁。
- **Sandbox**：Provider 合同 + 策略（network none / read-only /
  cap-drop ALL / no-new-privileges / 非 root / 资源限制 / 挂载白名单）+
  Test 与 Docker 两个 Provider；生产无隔离时 fail-closed。
- **加密**：AES-256-GCM 信封加密、AAD 绑定、三种 Key Provider、
  KEK 轮换、明文旧 Blob 明确报错。
- **Security Posture**：7 分类检查、严格 readiness 计算、
  如实报告 10 项阻塞。

本机实测：`partially_hardened`、`ROOT NOT ENROLLED`、
`NO FORMAL GOVERNANCE RULE ACTIVATED`、`DOCKER_INTEGRATION_NOT_RUN`。

**本阶段未交付**（如实）：Passkey 认证、Migration Manifest 审批、
Governance 激活门禁、统一备份管理器、Security Center UI。
这些依赖真实 Root 初始化或跨 Store 一致性设计，在 Root 未初始化、
Docker 不可用的前提下强行实现会产出无法验证的代码。

### POC-08 —— 已完成

目标：把 Committee 从「具备可验证安全边界的单机系统」推进为
「具有持久化身份、可验证隔离、可靠密钥、统一备份与安全状态控制台」。

已实现：

- **P0 缺陷修复**：DPAPI 持久化 KEK（跨重启可恢复）、13 项 Sandbox 隔离验证、
  Security Posture 改为动态探测。
- **P1 可信身份**：WebAuthn/Passkey（`@simplewebauthn/server@14.2.1`）、
  完整 Root Enrollment Ceremony、独立 Auth Store、会话双过期与撤销。
- **P2 数据保护**：Blob 加密闭环、SQLite 加密评估（实测确认明文，
  结论 `sqlite_encryption_unavailable`）。
- **P3 统一备份**：5 个 Store + Blob + Artifact、quiesce 一致性、
  HMAC 签名 Manifest、Restore Staging。
- **P4 迁移审批**：不可变 Manifest、指纹绑定、审批失效检测、
  Production Executor 永久锁定。
- **P5 治理门禁**：完整生命周期、7 项激活门禁、**不代填制度参数**。
- **P6 Sandbox**：13 项判据、固定 digest、禁止自动拉取。
- **P7 Security Center**：8 视图 + Security Center、5 个新 API。
- **P8 验收**：862 项测试（847 pass / 15 skip）、8 组演示。

本机实测：`security_ready_for_review`、`ROOT NOT ENROLLED`、
`NO FORMAL GOVERNANCE RULE ACTIVATED`、`PRODUCTION IMPORT LOCKED`、
`DOCKER_INTEGRATION_NOT_RUN`、`sqlite_encryption_unavailable`。

**未交付**（如实）：Apply Restore 自动执行、真实 Docker 验证、
Worker 容器化、凭据丢失恢复路径、TLS。

### POC-09 —— 已完成

目标：把 Committee 从「具备安全基础设施的单机原型」推进到
「能在严格隔离边界内可靠运行任务，并在异常后恢复状态」。

已实现：

- **P0 缺陷修复**：RunRequested 与 Outbox 原子提交（消除僵尸 Run）、
  `buildDockerArgs` 自行校验挂载（修复 fail-open）。
- **P1 运行可靠性**：Outbox 状态机（DB v2 + 迁移）、原子认领 + Lease、
  Dispatcher、RunRecoveryManager（五种决策，**不确定不重试**）。
- **P2 容器化**：DockerWorkerAdapter（满足 Adapter 合同）、
  ContainerLauncher、WorkspaceManager、BuildContext 白名单、ImageManifest。
- **P4 Apply Restore**：版本化目录 + 原子切换、九步流程、
  每步失败可回滚、拒绝系统目录。
- **P5 完整性审计**：五域引用校验，**只报告不修复**。
- **P6 多 Passkey**：注册第 2/3 把、标签管理、撤销保护、
  **无万能重置入口**。
- **P7 Operations Center**：Runtime / Sandbox / Recovery / Integrity 视图
  + 4 个受控 API。
- **P8 CI**：三 Job（Windows Platform / Linux Unit / Linux Docker）。

本机实测：`security_ready_for_review`、`ROOT NOT ENROLLED`、
`DOCKER_INTEGRATION_NOT_RUN`（17 项 Docker 测试 skip）、
`sqlite_encryption_unavailable`。

**未交付**（如实）：真实 Docker 验证、进程级数据目录锁、
Worker 容器真实隔离证明、跨设备密钥恢复、TLS。

### POC-10 —— 已实现，待验收

目标：把 Obsidian 官方 CLI 正式接入 Committee，成为 Agent 管理个人知识库、
委员会知识、项目文档与研究笔记的标准接口；并补足 POC-09 未完成的单实例锁。

已实现：

- **Obsidian CLI Adapter**：命令白名单（只读 26 / 受控写 8 / 禁止 62）、
  参数与路径校验、输出解析（JSON/TSV/CSV/文本，空结果识别）、
  能力探测（依据实际 help 输出）、多 Vault 精确选择。
- **统一知识管理层**：Source Registry（obsidian_vault / external_repository）、
  Project Registry、来源能力如实声明、目录白名单。
- **Agent 知识工具（17 个）**：全部经 Tool Gateway（组织门禁 + 技术门禁 +
  审批 + Permit + Journal）；无删除/移动/重命名/历史恢复/插件/主题/
  `eval`/任意 `command id`。
- **修改提案 + CAS**：baseContentHash 绑定、审批、应用前重读比对、
  写入后再次校验；冲突转 `stale` 且绝不覆盖用户改动。
- **单实例数据目录锁**：mkdir 原子竞争、心跳、五状态、遗留锁检测、
  人工恢复（精确 Instance ID；PID 存活需 `--force`）；`openCommittee` 默认开锁。
- **控制台**：Knowledge Sources 视图（来源 / CLI 状态 / 项目 / 提案 / 实例锁 / 就绪度）。
- **11 个就绪度维度**：真实探测，`production_readiness` 保持 `not_ready`。

本机实测：Obsidian CLI `1.16.2` / `ready` / 101 命令 / 1 Vault；
`knowledge_write_not_verified`（真实 Vault 写入未验证）；
`ROOT NOT ENROLLED`；`NO FORMAL GOVERNANCE RULE ACTIVATED`；
`PRODUCTION IMPORT LOCKED`；`sqlite_encryption_unavailable`；
`DOCKER_INTEGRATION_NOT_RUN`（本阶段不使用 Docker）。

### POC-11 —— 已实现，待验收

候选范围（依 POC-10 真实结果制定）：

- 真实 Vault 写入链路验证（需要用户明确授权的测试 Vault）
- 批量只读查询优化（减少 CLI 进程调用）
- 知识关系图谱（基于 CLI 的 links/backlinks，不重建解析引擎）
- 跨设备 Vault 配置迁移（不含凭据）
- 进程级锁在崩溃恢复流程中的自动化编排（仍需人工确认）
- 多用户 / 角色区分


---

## POC-12 建议（待批准，不自动开工）

- 真实模型 Provider 与 Agent Runtime 集成（需真实隔离验证为前提）
- Windows 原生隔离补齐 7 项未验证判据（子进程逃逸 / Job 限制 / 注册表 / DPAPI / 句柄 / 清理）
- 多 Agent 任务协同（多 WorkPackage 并行、队列可视化）
- 真实组织身份与治理的用户决策准备（Root Enrollment、制度参数）

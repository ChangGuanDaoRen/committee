# Committee 前人工作、开源项目与技术路线深度研究

> 日期：2026-12-21（UTC+08）
> 研究时间：2026-12-21上午；外部元数据按当日GitHub API、官方文档、ar5iv镜像、npm/PyPI元数据和静态发布物读取。
> 本地检查版本：`C:\tools\my-agent` HEAD `cfd52d0c917eca9f1e7c7ceb960fba8db2e61f52`；`C:\central` HEAD `b1c505f`；`C:\committee`本轮为首个本地commit，无远程。
> 证据标记：**[源码]**直接读取仓库源码/Schema/测试/发布包；**[文档]**官方README/文档/官网；**[论文]**论文原文或ar5iv镜像；**[事实]**本地实测；**[判断]**研究结论。
> 重要限制：本轮只读，没有运行第三方安装脚本、没有启动Docker、没有导入真实密钥、没有把官网能力描述等同于源码事实。

## 1. 执行摘要

### 1.1 一句话结论

Committee应当走**方案D：组织治理内核自主开发＋统一Runtime Adapter＋选择性外部组件**。Paperclip和Trinity分别证明“AI组织控制面”和“多CLI Runtime/容器/门禁/审计”已经高度成熟，但它们都没有Committee要求的**用户根治理、Root Charter、多级委员会、正式会议、提案/表决/决议、Mandate与责任链**。这些制度内核不能交给Paperclip、Trinity、LangGraph或任何单一大Runtime框架。

### 1.2 最值得关注的五个项目

| 排名 | 项目 | 原因 | 对Committee的用法 |
|---:|---|---|---|
| 1 | Paperclip | 源码证明有Company、Agent汇报树、Goal、Issue、Approval、Decision、ActivityLog、Heartbeat、Budget、多Runtime Adapter、Agent身份、成本核算 | 不作为组织内核；深借Adapter、审批、审计、任务恢复、身份和成本控制；可做外部参考系统/PoC |
| 2 | Trinity | 源码证明有多CLI Runtime抽象、容器隔离、per-agent token、guardrail、skill gate、operator queue、audit、git-versioned memory | 作为Runtime Adapter/Tool Gateway/隔离设计参考；不作为唯一Runtime |
| 3 | Moise | 源码和XSD证明OS=Structural/Functional/Normative Specification，Role/Group/Mission/Norm/Cardinality/Compatibility | 直接映射Committee领域概念，但不引入Java运行库 |
| 4 | OpenHands SDK/Agent Server/ACP | 源码证明OpenHands已从单Agent转向多后端/多Agent：SDK、Conversation、Event、Confirmation、MCP、ACP兼容Claude Code/Codex/Gemini/Pi/OpenCode | 作为OpenHands/ACP Runtime Adapter候选和外部Agent接入参考 |
| 5 | LangGraph / Microsoft Agent Framework / OpenAI Agents SDK / Google ADK | 四大Runtime都提供Session/Run/Checkpoint/Interrupt/MCP/Tool/Trace等关键能力 | 不选一个写死；通过Adapter接入，借恢复与HITL机制 |

### 1.3 最重要的三项学术/理论成果

| 成果 | 来源 | 对Committee的直接价值 | 限制 |
|---|---|---|---|
| Moise OS三分模型（SS/FS/NS） | Moise源码、XSD、house-building例子 | Committee可把Committee/Role/RoleAssignment映射到SS，把Goal/Mission/WorkRequest映射到FS，把Mandate/Obligation/Permission映射到NS | BDI/Java/LGPL；不是LLM Runtime；没有会议/根治理 |
| Generative Agents | UIST’23论文、官方代码 | 委员个人记忆应包含Observation、Planning、Reflection；长期记忆与组织档案分域 | 是社会模拟，不是组织治理系统 |
| OrgAgent | arXiv:2604.01020论文/ar5iv镜像 | 证明“治理/执行/合规分层”能改善推理与token效率；提示委员会可分层但不能把分层误当治理 | 没有组织身份、会议、决议、授权、责任追踪；论文局限明确 |

### 1.4 直接复用 / 集成 / 自研

| 类别 | 结论 |
|---|---|
| 可以直接复用 | my-agent的Runtime资产、lock/atomic/event/projection/approval思想；OpenTelemetry的Span概念；Temporal/DBOS的恢复语义参考；MCP/A2A/ACP协议语义 |
| 应当通过Adapter/API集成 | Paperclip参考系统（可选）、Trinity/OpenHands/ACP/LangGraph等Runtime后端；MCP工具；未来Cedar/OPA sidecar |
| 必须自主开发 | Root Principal、Root Charter、SovereignDirective、Committee/多级关系、Membership、RoleAssignment、Mandate、Meeting/Proposal/Vote/Decision/Minutes、组织权限门禁、责任链、组织事件、档案 |
| 完全不值得重做 | 模型供应商适配、通用Agent Loop、MCP Client、ACP CLI启动、通用Workflow恢复、全文/向量检索、前端基础组件、通用日志追踪 |

### 1.5 对总体架构的修改建议

将原规划中的“Organization Core＋Agent Runtime＋Evidence”进一步改为四层边界：

```mermaid
flowchart TB
  U[用户 Root Principal] --> OC[Organization Core<br/>组织控制面：权威事实源]
  OC --> MC[Meeting & Decision<br/>会议/表决/决议/Minutes]
  OC --> MA[Mandate & WorkRequest<br/>授权/委派/责任链]
  MA --> RA[Runtime Adapter Layer<br/>统一运行适配]
  RA --> RT1[my-agent Runtime]
  RA --> RT2[OpenHands / ACP]
  RA --> RT3[LangGraph / CLI / 其他Runtime]
  RA --> TG[Tool Gateway<br/>技术执行门禁]
  TG --> TOOLS[MCP / 内置工具 / 外部API]
  OC --> KG[Knowledge & Archive<br/>个人/组织/档案分域]
  TG --> AUD[Audit & Evidence<br/>组织事件＋运行事件＋Artifact]
  RA --> AUD
```

关键改动：

1. Runtime不再是核心权威数据源，Organization Event Store才是组织事实源。
2. Agent Runtime统一走Adapter，Runtime可替换；my-agent作为第一适配器，不是唯一Runtime。
3. Tool Gateway独立于Runtime，执行前做双门禁；外部Runtime不得绕过。
4. Knowledge/Archive与Run Log分离，central迁移为个人/工程知识Artifact，不自动成为组织Decision。

### 1.6 对my-agent和central迁移规划的影响

| 旧项目 | 影响 |
|---|---|
| my-agent | 不再继续扩展组织治理功能；保留为Runtime Adapter首选、Model/MCP/Approval/Trace资产来源；组织领域模型、Root、Meeting、Mandate全部在Committee重写 |
| central | 不直接作为组织数据库；`notes/`、`decisions/`、`install/`导入为历史/个人/工程Artifact；`temp/`只做可恢复资料来源，不进入正式组织事实 |
| Paperclip/Trinity/OpenHands | 不取代my-agent；my-agent的Windows/Node26/零运行时依赖与既有测试更贴近MVP |

### 1.7 MVP技术方案

**MVP采用：Windows本地Node 26＋零第三方运行时依赖＋`node:sqlite` SQLite WAL＋组织事件/运行事件分离＋文件Artifact＋单Organization Writer＋my-agent Runtime Adapter＋Tool Gateway双门禁＋最小会议/决议原型。**

不引入：Paperclip整仓、Trinity Docker、LangGraph、Temporal、Restate、OPA/Cedar/OpenFGA、任何数据库服务器。

### 1.8 最先完成的三个技术验证

| 优先级 | PoC | 验收 |
|---:|---|---|
| P1 | Org Store＋单Writer＋Projection＋备份恢复 | 断电/尾部损坏/重复eventId/备份恢复测试通过；测试home与真实home隔离 |
| P2 | Runtime Adapter＋my-agent Run＋双门禁 | 组织Mandate缺失/撤销/Scope超界时工具不执行；审批指纹变化即失效 |
| P3 | Meeting状态机＋确定性计票＋Decision→Mandate | 同一事件序列产生同一Decision；未达quorum不生成授权；Decision可回溯到Vote/Minutes/Artifact |

### 1.9 仍需用户决策的问题

1. 唯一Root Principal身份与根确认凭据方案。
2. Root保留事项清单与哪些事必须SovereignDirective。
3. 创始中央委员会、创始Member、总委员长权限边界。
4. MVP是否允许先做**test_only会议制度**，正式制度何时激活。
5. my-agent何时冻结新功能、central何时停止新增正式判断。
6. 是否允许后续实机运行Paperclip/Trinity/OpenHands做只读隔离PoC（Docker/Node/Python依赖与端口）。

## 2. 研究方法与证据标准

### 2.1 本轮实际做了什么

- GitHub API核实候选项目：元数据、创建/最近push时间、Git Tree、关键源码、License、最近commit。
- 用`raw.githubusercontent.com`和GitHub Contents读取核心Schema/服务/Adapter/测试。
- 用ar5iv镜像读取OrgAgent、Generative Agents、MetaGPT、ChatDev、CAMEL、AgentVerse、SARC论文正文。
- 用npm/PyPI元数据核实发布版本；Vagaris npm发布包被静态解包，未执行安装脚本。
- 本地Node 26探针验证`node:sqlite`能力。
- 本地只读检查`C:\tools\my-agent`、`C:\central`结构和历史文档。

### 2.2 没有做的事

- 没有运行Paperclip、Trinity、OpenHands、Temporal、Restate、DBOS、LangGraph、OPA、Cedar或OpenFGA。
- 没有安装npm/PyPI包，没有执行`postinstall`或第三方脚本。
- 没有把任何项目的README能力当作已实现。
- 没有检索付费墙后的内容；Vagaris官网访问不稳定时，以GitHub组织、npm发布物和搜索摘录为限。

### 2.3 证据解释

- “最新版本”分三类：仓库VERSION、包发布元数据、最近commit。没有正式release的项目只写最近commit。
- “活跃度”不等同质量；AgentVerse虽仍有公开仓库，但最近commit为2024-09-09。
- “许可证”只读根目录License；依赖、文档、模型和数据的单独授权需在使用前再审查。

## 3. 直接竞品与相似AI组织平台

### 3.1 Paperclip

#### 3.1.1 真实性与当前状态

- 官方仓库：`paperclipai/paperclip`，2026-03-02创建，MIT License；GitHub显示★123344、fork20599；最近commit`e1771078`，2026-12-21 02:02Z。**[源码]**
- npm：`paperclipai@2026.1214.0`、`@paperclipai/adapter-utils@2026.1214.0`，声明MIT、Node>=24.11。**[事实]**
- 体量大：Git Tree完整19786个文件，pnpm monorepo，`packages/db`有大量PostgreSQL/drizzle migrations。**[源码]**

#### 3.1.2 真实实现

源码确认的模块：

- `packages/db/src/schema/companies.ts`：Company有`defaultResponsibleUserId`、`defaultDecisionOwnerUserId`、`budgetOwnerUserId`、`requireBoardApprovalForNewAgents`、`agentIdentityPolicy`。**[源码]**
- `packages/db/src/schema/agents.ts`：Agent属于Company，字段含`role/title/reportsTo/adapterType/adapterConfig/runtimeConfig/budgetMonthlyCents/permissions/lifecycleState`。**[源码]**
- `packages/db/src/schema/company_memberships.ts`：Membership是`companyId＋principalType＋principalId＋status＋membershipRole`，支持一个principal跨多个Company。**[源码]**
- `packages/db/src/schema/principal_permission_grants.ts`：permissionKey＋scope＋grantedByUserId。**[源码]**
- `packages/db/src/schema/approvals.ts`与`server/src/services/approvals.ts`：审批由`decidedByUserId`决定，hire approval与record review会同步。**[源码]**
- `packages/db/src/schema/decisions.ts`：Decision由originAgent/originIssue/originRun产生，含options、effects、signedSpec、idempotencyKey、expiry、continuationPolicy。**[源码]**
- `packages/db/src/schema/activity_log.ts`：Activity按Company、Actor、Entity、Agent、Run、ResponsibleUser记录，并有大量索引。**[源码]**
- `packages/adapter-utils/src/types.ts`：Adapter结果含Usage、cost、session、recovery证据、错误分类、runtimeServices；`packages/adapters/AUTHORING.md`明确“no-remote-git”跨Run持久化合同。**[源码/文档]**
- `doc/AGENT-IDENTITY.md`：每个Agent有持久Ed25519 keypair，公钥由API读取，私钥加密存储并仅交给受信managed runtime。**[文档/源码证据]**
- `server/src/services/authorization.ts`、`access.ts`：有instance admin、membershipRole、privacy、grant、privacy mode等权限检查。**[源码]**

#### 3.1.3 七个指定问题

1. **Paperclip组织是否本质是汇报树？**  
   结论：是，Company内部核心是`agents.reportsTo`形成的汇报树，再加上Project/Goal/Issue/Goal层级；`company_memberships`允许多Company，但不是多级委员会。**[源码/判断]**
2. **是否支持一个主体跨多个委员会或组织任职？**  
   支持跨Company membership，但没有“同一Principal同时担任多个Committee不同Role”的组织语义；Agent本身绑定一个Company。**[源码/部分验证]**
3. **决策/审批与正式会议、提案、表决、决议有何区别？**  
   Paperclip Approval/Decision是单人或配置决定的attention/action，绑定Issue/Run/effect；没有Meeting、quorum、Vote、Minutes、正式决议生成。**[源码/判断]**
4. **能否支持独立Root治理权？**  
   不能直接支持。它有instance admin、Company owner/admin、board用户，但没有独立于Company和职位的Root Charter/SovereignDirective。**[源码/判断]**
5. **Adapter是否适合作为Runtime接入层参考？**  
   是。Adapter类型、结果、Usage/cost、恢复证据、no-remote-git合同都值得借鉴；但不应照搬其`heartbeat/company/agent`耦合。**[源码/判断]**
6. **哪些模块可独立复用？**  
   Adapter接口思想、Usage/cost会计、Approval/Decision effect、ActivityLog索引、Agent身份、heartbeat恢复、workspace sync。**[判断]**
7. **以它为基础二开的耦合风险？**  
   Company/Agent/Project/Issue/Heartbeat/Approval/Activity/Auth/Plugin深度耦合；引入Root/Committee/Meeting会重写大量Schema、服务、UI和测试，维护上游分叉成本高。**[判断]**

#### 3.1.4 三种用法评估

| 用法 | 可行性 | 结论 |
|---|---|---|
| 作为独立外部系统通过接口接入 | 中 | 可用于参考运行/PoC，但不应成为组织事实源 |
| 复用部分技术模块 | 高 | Adapter/审计/身份/成本思想可借鉴；直接包复用受Node24/PostgreSQL/大体量限制 |
| 大幅二开为基础 | 低 | Company模型与多级委员会制度冲突，不建议 |

### 3.2 Trinity

#### 3.2.1 真实性与当前状态

- 官方仓库：`Abilityai/trinity`，Apache-2.0；最近commit`57bc6c1`，2026-12-17；VERSION`1.1.0`。**[源码]**
- README声明自托管、Claude Code/Codex/Gemini CLI/OpenCode、departments/roles/reporting lines、Cornelius、git-versioned memory、append-only audit、guardrail events。**[文档]**

#### 3.2.2 源码证据

- `docker/base-image/agent_server/services/runtime_adapter.py`：抽象`AgentRuntime`，能力包括chat continuity、session tab resume、MCP、cost reporting、async dispatch、image input；实现Claude/Codex/Gemini/OpenCode。**[源码]**
- `src/backend/db/schema.py`与127个Alembic migrations：agent ownership、schedule、chat、activity、permissions、guardrail、operator queue、agent memory、execution等。**[源码]**
- `src/backend/services/agent_auth.py`：backend→agent server每Agent token，HMAC-SHA256(master,prefix+agentName)，fail-closed。**[源码]**
- `src/backend/services/agent_service/permissions.py`：agent reach只根据DB边缘/spawn记录，Docker读取失败时fail closed。**[源码]**
- `src/backend/client_portal/asks/models.py`：WorkspaceAsk类型包括question/approval/alert/credential，有pending/answered/dismissed/cancelled/expired，不等同会议。**[源码]**
- `headless_executor.py`：长任务、JSONL恢复、stall watchdog、过程注册、终止权限。**[源码]**

#### 3.2.3 对Committee的Runtime价值

- 值得借鉴：Runtime抽象、能力描述、容器隔离、每Agent身份、git memory、guardrail/skill gate、审计、成本与Token控制。
- 不适合直接采用：Docker中心、Python/Vue/Redis/Postgres依赖、Windows原生冲突；组织模型是部门/角色/汇报线，不是委员会；Approval不是组织决议。
- 判断：Trinity适合作为Runtime Adapter参考或可选外部Runtime，不适合作为Committee唯一底层Runtime。**[判断]**

### 3.3 Vagaris

#### 3.3.1 核实结果

- 官网`vagaris.org`存在，搜索摘录称其“reads how your company works…under explicit authority…checks every result”；本机直连不稳定，未完整抓取。**[文档/尚未验证]**
- GitHub组织`vagarylabs`公开仓库只有工具、`homebrew-vagaris`、组织profile，没有组织平台源码。**[源码]**
- Homebrew配方指向`@vagarylabs/vagaris` npm包，声明MIT；最新0.3.3，description“orchestrate AI agent teams to run a business”。**[发布物]**
- npm包静态解包后：README和架构图与Paperclip高度相似，常量含`LEGACY_PRODUCT_SLUG="paperclip"`、`LEGACY_PACKAGE_NAMESPACE="paperclipai"`，SBOM含`@paperclipai/adapter-utils`与`@vagarylabs/server`。**[源码/发布物]**
- package.json声明源码仓库`Cramraika/vagris`，当前GitHub 404，无法核实公开源码。**[事实]**

#### 3.3.2 判断

- Vagaris可能提供与Paperclip类似的组织运行概念，但**公开证据不足以证明独立成熟实现**。
- 它不应进入Committee依赖；仅继续跟踪公开源码、与Paperclip关系、商标和发布链。**[判断]**

## 4. 传统多智能体组织理论和组织建模

### 4.1 Moise

#### 4.1.1 源码与模型

- 仓库：`moise-lang/moise`，LGPL-3.0；最近push2026-10-02。**[源码]**
- `src/main/resources/xml/os.xsd`：OS由`structural-specification`、`functional-specification`、`normative-specification`组成。**[源码]**
- SS：RoleDefinitions、LinkTypes、GroupSpecification；Role可继承，Group规定role min/max、links、compatibility。**[源码]**
- FS：Scheme含Goal tree（sequence/parallel/choice）、Mission含goals和min/max。**[源码]**
- NS：Norm绑定role＋mission＋type＋time-constraint＋condition。**[源码]**
- `OEAgent.adoptRole`检查角色存在、非抽象、cardinality、compatibility；agent可以有RolePlayer和MissionPlayer。**[源码]**

#### 4.1.2 对Committee的映射

| Moise | Committee建议 |
|---|---|
| Group / GroupSpecification | Committee / CommitteeCharter |
| Role / Role inheritance | RoleDefinition / RoleRevision |
| RolePlayer | RoleAssignment（Member＋Membership＋Role＋Committee） |
| Link | CommitteeRelation或MandatedAuthorityEdge |
| Goal / Plan | Goal / Plan / WorkBreakdown |
| Mission | Mandate或WorkMission |
| Norm(obligation/permission) | Obligation / Permission / MandateConstraint |
| OE（Organisation Entity） | 当前组织运行实例Projection |
| adoptRole | appointRole（必须经Root/Committee授权事件） |

#### 4.1.3 不照搬的部分

- 不把Java OE作为运行时；不把XML作为唯一Schema；不采用BDI Agent推理模型；不复制LGPL代码。
- Moise没有会议、表决、Root、现代LLM工具调用、成本/审计概念。

### 4.2 JaCaMo

- 仓库：`jacamo-lang/jacamo`，LGPL-3.0；最近push2026-10-16；整合Jason（Agent）、CArtAgO（Environment）、Moise（Organisation）。**[源码]**
- 对Committee价值：证明组织层、Agent层、环境/工具层应分离并共享运行语义。
- 限制：Java/BDI/Gradle，不适合作为Node/Windows本地Committee基础；组织模型仍不含正式会议和Root治理。

### 4.3 AGR与OperA

- AGR（Agent-Group-Role）本轮未找到比论文/历史框架更可靠的一手现代实现证据；作为概念提醒：Agent、Group、Role不能混为一体。**[文档/判断]**
- OperA本轮公开检索未定位到可审计的现代开源实现；不纳入技术选型，只保留“组织目标/结构/规范分离”的理论背景。**[文档/判断]**

## 5. AI Agent公司、组织与社会研究

### 5.1 OrgAgent

- 论文：`OrgAgent: Organize Your Multi-Agent System like a Company`，arXiv:2604.01020，作者Yiru Wang、Xinyue Shen、Yaohui Han、Michael Backes、Pin-Yu Chen、Tsung-Yi Ho，2026-04-01提交。**[论文]**
- 结构：Layer A Governance（CEO/CTO/COO规划、技能分配、资源约束），Layer B Execution（Drafter/Reviewer/Specialist），Layer C Compliance（CSO格式化、CCO结构检查）。**[论文]**
- 结果：在MuSR、MuSiQue、SQuAD2.0上，hierarchical通常优于flat/single；示例GPT-OSS-120B在SQuAD2.0 F1提高102.73%、token减少74.52%。**[论文]**
- 局限：MMLU/MMLU-Pro提升有限；固定最大轮数；只评估有限模型/任务/组织设置；未评估延迟、重复稳定性和人工评价。**[论文]**
- 未发现公开官方代码；GitHub同名项目不能确认为论文实现。**[源码/尚未验证]**
- 对Committee：只能借鉴“分层规划/执行/审查提高可追溯性”和“组织结构影响成本”；不能把OrgAgent当组织治理系统。**[判断]**

### 5.2 MetaGPT

- 论文：`MetaGPT: Meta Programming for a Multi-Agent Collaborative Framework`，arXiv:2308.00352；仓库`FoundationAgents/MetaGPT`，MIT；最近commit2026-01-21。**[论文/源码]**
- 源码有Role（ProductManager/Architect/Engineer/QA等）、Action、Team、Environment、Memory、SOP式动作链。**[源码]**
- 价值：把人类SOP、岗位产物、角色依赖变成Agent协作流程；可借鉴Meeting/WorkRequest中的“角色→产物→审查→交付”。
- 限制：SOP/角色是框架提示和代码结构，不是正式组织授权；没有组织身份、会议、决议和Root。

### 5.3 ChatDev

- 论文：`ChatDev: Communicative Agents for Software Development`，arXiv:2307.07924；仓库`OpenBMB/ChatDev`，Apache-2.0；最近commit2026-10-30。**[论文/源码]**
- 新版代码已不是单纯论文链：包含YAML节点、Agent、Memory、MCP、Workflow、Runtime。**[源码]**
- 价值：阶段化软件开发角色协作和“communicative dehallucination”；可借会议中不同Role意见汇总。
- 限制：本质多Agent对话/工作流，不是组织治理。

### 5.4 CAMEL

- 论文：`CAMEL: Communicative Agents for “Mind” Exploration of Large Language Model Society`，arXiv:2303.17760；仓库Apache-2.0；最近commit2026-12-14。**[论文/源码]**
- 价值：角色扮演、自治合作、Workforce/Worker/TaskChannel；对委员之间多角色协商有参考价值。
- 限制：没有正式组织制度。

### 5.5 AgentVerse

- 论文：`AgentVerse: Facilitating Multi-Agent Collaboration and Exploring Emergent Behaviors`，arXiv:2308.10848；仓库Apache-2.0；最近commit2024-09-09。**[论文/源码]**
- 价值：组队、角色分配、协作规则。
- 判断：维护活跃度低，不建议采用。

### 5.6 Generative Agents

- 论文：`Generative Agents: Interactive Simulacra of Human Behavior`，UIST’23，DOI`10.1145/3586183.3606763`；官方代码Apache-2.0。**[论文/源码]**
- 机制：完整自然语言经历记录＋检索＋反思＋计划；证明Observation/Planning/Reflection各自提升可信度。**[论文]**
- 对Committee：委员个人长期记忆至少分三类：
  - 主体个人记忆：Member跨委员会的能力、偏好、经验。
  - 职务记忆：Member在某Committee/Membership/Role下的工作上下文。
  - 公共知识：Committee共享知识。
  - 正式档案：Decision/Minutes/Evidence/Artifact。
  - 运行日志：Run/Tool/Trace，不等同档案。
  - 用户个人知识：Root私有域，不能默认对委员开放。

## 6. Agent Runtime与运行基础设施

### 6.1 LangGraph

- 仓库`langchain-ai/langgraph`，MIT；最近commit2026-12-19；PyPI`langgraph@1.3.5`、`langgraph-checkpoint@4.4.1`。**[源码/事实]**
- `BaseCheckpointSaver`提供get/list/put/put_writes/delete_thread/copy_thread；`Pregel`、checkpoint、interrupt、resume等源码证据完整。**[源码]**
- 价值：Checkpoint/Interrupt/Resume、状态图、子图、持久化。
- 限制：Python依赖；组织治理无关；如果进入Committee，必须作为Runtime后端而不是内核。

### 6.2 Microsoft Agent Framework

- 仓库`microsoft/agent-framework`，MIT；最近commit2026-12-18；PyPI`agent-framework@1.29.0`。**[源码/事实]**
- 源码有Agent、Session、Workflow、WorkflowCheckpoint、MCP、Observability、RequestInfo/HITL。**[源码]**
- 价值：企业级Agent/Workflow/Checkpoint/MCP/OTel整合。
- 限制：体量和依赖大；MVP不采用。

### 6.3 OpenAI Agents SDK

- 仓库`openai/openai-agents-python`，MIT；最近commit2026-12-21；PyPI`openai-agents@0.28.0`。**[源码/事实]**
- 源码有Runner/AgentRunner、RunState、Session、MCP、Guardrail、Sandbox、ToolApprovalItem。**[源码]**
- 价值：轻量Run/Session/Interrupt/Approval/Guardrail；RunState恢复思路清晰。
- 限制：OpenAI生态倾向；组织治理无关。

### 6.4 Google ADK

- 仓库`google/adk-python`，Apache-2.0；最近commit2026-12-21；源码`__version__="2.17.1"`。**[源码]**
- 源码有SessionService、SqliteSessionService、OpenInterrupt、ToolConfirmation、Workflow Replay、A2A、MCP。**[源码]**
- 价值：Session Event、统一Interrupt索引、ReplayManager。
- 限制：Google生态与依赖大；不作为MVP。

### 6.5 OpenHands SDK/Agent Server/ACP

- `OpenHands/OpenHands`主仓库README已定位为Agent Canvas，支持OpenHands、Claude Code、Codex、Gemini、Pi、OpenCode和ACP兼容Agent；package`@openhands/agent-canvas@1.57.0`。**[文档/源码]**
- `OpenHands/software-agent-sdk`包含`openhands-sdk@1.73.1`和`openhands-agent-server`，MIT；SDK有Agent、Conversation、EventStore、ConfirmationPolicy、SecurityAnalyzer、MCP、ACP、Workspace。**[源码/事实]**
- ACP官方仓库`agentclientprotocol/agent-client-protocol`，Apache-2.0；OpenHands文档证明Claude Code/Codex/Gemini/Pi/OpenCode命令。**[文档]**
- 价值：外部CLI Agent统一接入的现实参照；OpenHands Agent Server可作为多后端控制面参考。
- 限制：不是组织权威；Python/Node混合依赖。

### 6.6 Committee是否自己实现Runtime

结论：**MVP不从零实现通用Agent Runtime；但必须自己控制Run登记、组织授权、Tool Gateway、事件关联和结果验收。**

- 自己控制的：RunIntent、WorkRequest→Run映射、InvocationContext、Tool Gateway、Approval、Artifact/Evidence、成本上限、恢复。
- 委托Runtime的：模型调用、工具建议、会话循环、MCP client、checkpoint/resume内部细节、模型供应商适配。
- 需要Adapter统一：my-agent、OpenHands/ACP、简单CLI、未来LangGraph。

## 7. Agent Governance、身份与权限执行

### 7.1 IBM CPEX核实

- 多轮检索“CPEX IBM agent governance”等未找到可靠官方项目或论文；搜索主要误命中IBM CPLEX、数据集和二手文章。**[文档/未验证]**
- 结论：本轮不把IBM CPEX作为事实对象；若用户指的是另一准确名称（如Agent Identity、ContextForge、CP4A等），需要重新核实。**[判断]**

### 7.2 SARC

- 论文：`SARC: A Governance-by-Architecture Framework for Agentic AI Systems`，作者Gaston Besanson，2026-05，仓库`besanson/sarc-governance`，Apache-2.0。**[论文/源码]**
- 贡献：Constraint为`src/class/pred/verif/resp`对象，编译到PAG（Pre-Action Gate）、ATM（Action-Time Monitor）、PAA（Post-Action Auditor）、ER（Escalation Router）；Specification-Trace Correspondence可检查。**[论文/源码]**
- 仓库有`src/sarc_governance`、tests、benchmarks、stores（memory/jsonl/sqlite）和adapters。**[源码]**
- 限制：论文明确未完成与主流Runtime生产集成；合成任务，不代表生产治理成熟度。
- 对Committee：借鉴四层执行点和“规格↔Trace对应”，不直接采用包。**[判断]**

### 7.3 OPA、Cedar、OpenFGA

| 项目 | 当前状态 | 对Committee |
|---|---|---|
| OPA | Apache-2.0，最近push2026-12-18，成熟通用PDP | 不作为组织Mandate权威；未来可把技术Tool Gate的部分评估委托给sidecar，但MVP零依赖不引入 |
| Cedar | Apache-2.0，最近push2026-12-18，结构化实体/层级/Schema | 最贴近Committee结构化权限；P1后做Node/Rust集成PoC |
| OpenFGA | Apache-2.0，最近push2026-12-18，Zanzibar关系授权 | 借鉴关系索引和check/listObjects；不用于Mandate/Decision生命周期 |

### 7.4 双重权限门禁设计

```mermaid
sequenceDiagram
  participant R as Runtime
  participant A as Runtime Adapter
  participant O as Organization Policy Gate
  participant T as Tool Gateway
  participant X as External Tool
  participant E as Audit/Evidence

  R->>A: ToolCall(runId, tool, args)
  A->>O: evaluate(mandate, membership, role, decision, task)
  alt 组织拒绝
    O-->>A: deny(reason)
    A->>E: org_policy.deny
  else 需要人工/会议批准
    O-->>A: require_approval(scope,fingerprint)
    A->>E: org_policy.approval_required
  else 允许
    O-->>A: allow(mandateScope)
    A->>T: execute(tool,args,invocationContext)
    T->>T: 技术schema/资源/风险/预算检查
    alt 技术拒绝
      T-->>A: deny(code)
      A->>E: tool_gate.deny
    else 需审批
      T-->>A: require_approval
      A->>E: tool_gate.approval_required
    else 执行
      T->>X: call
      X-->>T: result/artifacts
      T->>E: action.executed + artifact hash
      T-->>A: result(evidenceRefs)
    end
  end
```

## 8. 工作流、持久化与事件系统

### 8.1 外部技术

| 技术 | 证据 | 适用判断 |
|---|---|---|
| Temporal | MIT，成熟Durable Execution，Go server＋多语言SDK | MVP不采用；部署重，但“workflow history＋activity retry”思想可借鉴 |
| Restate | BSL1.1，Durable Execution、state、timer、trace | 许可证排除默认依赖；个人本地可研究，不进Committee核心 |
| DBOS Transact TS | MIT，Postgres-backed durable workflows | Node/TS贴合，但MVP本地SQLite更合适；未来多进程队列可再评估 |
| OpenTelemetry | Apache-2.0 | 采用Span语义，MVP自定义内部Trace，后续导出OTel |

### 8.2 Committee事件方案

| 域 | 权威来源 | 内容 | 保留策略 |
|---|---|---|---|
| Organization Event | Committee Org Event Store | Root/Committee/Member/Role/Mandate/Meeting/Proposal/Vote/Decision/Task/Evidence | 不可物理删除；只允许supersede/revoke事件 |
| Runtime Run Event | Runtime Adapter登记的Run Event | Run/Step/ToolCall/Interruption/Approval/Result/Cost | 保留执行事实；不反向改组织事实 |
| Artifact Store | 文件系统＋hash index | Minutes、报告、工作产物、附件、导入历史文件 | content-addressed，事件只引用hash |
| Knowledge Projection | SQLite/FTS/可选向量索引 | 检索和组织知识视图 | 可重建，不是事实源 |
| Outbox | SQLite outbox表 | 跨子系统副作用、通知、Runtime派发 | 至少一次＋幂等消费者 |

崩溃恢复：

1. 组织写：单Writer＋SQLite事务；`BEGIN IMMEDIATE`→检查expectedRevision→插入事件→更新Projection→同一事务提交。
2. Runtime派发：先写dispatch intent和idempotencyKey；Adapter确认后写dispatched；执行结果回来写completed/failed/outcome_unknown。
3. 工具副作用：Tool Gateway先持久化Action＋fingerprint；派发后失败不自动重试，进入outcome_unknown。
4. 恢复：启动扫描lease过期、outcome_unknown、未完成Outbox；组织事实不根据Runtime猜测补齐。

## 9. Committee与现有项目的核心差异

| 维度 | Paperclip/Trinity/OpenHands | Committee |
|---|---|---|
| 最高主体 | 用户/Board/Owner/Admin | 独立Root Principal＋Root Charter＋SovereignDirective |
| 组织形态 | Company/Department/汇报树 | 中央委员会＋多级委员会＋跨任职Membership |
| 决策 | Approval/Attention/Ask | Meeting→Proposal→Vote→Decision→Mandate→WorkRequest→Evidence |
| Runtime | 内部或受支持Runtime | 可替换Runtime Adapter；Runtime无组织权威 |
| 权限 | 用户角色/Tool Gate | 组织Mandate门禁＋技术Tool Gate双AND |
| 记忆 | Agent memory/平台知识 | 个人/职务/公共/档案/日志分域 |
| 数据 | 平台DB | 本地SQLite＋Artifact＋可备份导出，组织事件不可删除 |

## 10. 四种总体技术路线比较

| 方案 | 优点 | 缺点 | 评分（长期制度/第一版成本/复杂度/自由度/根安全/扩展/数据/许可/维护/迁移/自主性） | 结论 |
|---|---|---|---|---|
| A完全自主 | 最大自主；无上游锁定 | Runtime/工具/MCP/恢复/成本全部重做；风险最高 | 综合7.0：制度自由度最高，但第一版成本和维护风险不可接受 | 不选完整A |
| B以Paperclip等组织平台二开 | 起点快，功能多 | Company/汇报树/Auth/DB/Plugin深度耦合；Root和委员会难改；Node24/Postgres | 6/7/5/5/6/7/5/7/4/5/5 | 不选 |
| C自研组织内核＋成熟Runtime | 制度自由＋运行成熟；但容易绑定单一Runtime | Runtime适配成本；外部Runtime可能绕过授权 | 9/7/7/8/8/7/8/8/6/7/8 | 接近但不完整 |
| D混合：自研组织内核＋统一Adapter＋可选外部组件 | 内核自主、Runtime可替换、按需集成、迁移风险最低 | 需要严格接口和PoC控制范围 | 10/7/7/9/9/9/9/8/7/8/9 | **推荐** |

## 11. 推荐总体架构

### 11.1 核心领域模型

| 实体 | 权威来源 | 说明 |
|---|---|---|
| Principal | Org Store | 用户、Agent、Service等责任主体；用户Root是唯一根主体 |
| RootCharter / CharterRevision | Org Store | 根制度文本与版本，不在代码中硬编码正式制度 |
| SovereignDirective | Org Store | Root一次性命令，带challenge/action hash/fresh确认 |
| Committee / CommitteeRelation | Org Store | 多级委员会和固定source/target关系 |
| Member / Membership | Org Store | Agent主体与跨委员会成员关系 |
| RoleDefinition / RoleAssignment | Org Store | 职务定义与任命，含Mandate范围 |
| Mandate / Delegation / Commitment | Org Store | 授权、协商委派、执行责任 |
| Meeting / Proposal / Vote / Decision / Minutes | Org Store | 正式会议制度 |
| Goal / Plan / Task / WorkRequest | Org Store | 目标到执行的工作链 |
| Artifact / Evidence | Artifact Store＋索引 | 正式档案与验收证据 |
| Run / Action / Approval | Run Store | 执行事实，不回写组织权威 |
| KnowledgeItem | Knowledge Projection | 可重建检索视图，不是事实源 |

### 11.2 核心子系统

| 子系统 | MVP实现 | 后续 |
|---|---|---|
| Organization Core | SQLite Org Store、单Writer、领域事件、Projection | Cedar/OPA可选评估、跨节点Writer |
| Meeting Service | 状态机、确定性计票、Minutes Artifact | UI、异步阶段、联署 |
| Mandate Service | RBAC＋ABAC＋Mandate scope证明、撤销链 | 复杂委托链证明 |
| Runtime Adapter | my-agent、fake CLI、OpenHands/ACP探针 | Trinity/LangGraph后端 |
| Tool Gateway | 内置工具＋MCP＋Approval＋Artifact | 沙箱/远程工具代理 |
| Audit Service | Org/Run事件、Trace、hash索引 | OTel导出、不可篡改链 |
| Knowledge Service | SQLite FTS＋分域ACL | 向量检索、知识评审 |
| Frontend | 最小Root/Committee/Meeting/Task/Audit UI | 移动/远程模式 |

### 11.3 运行进程边界

MVP单进程Node API＋同进程Adapter；可选Runtime子进程/外部服务。禁止外部Runtime直接访问Org Store；只允许通过Adapter API和InvocationContext。

### 11.4 权限与安全

- 根认证：独立Root Registry＋根确认凭据＋fresh challenge＋expectedRootRevision＋action hash；远程Sovereign默认关闭。
- Agent身份：长期Ed25519身份＋短期Invocation Proof。
- 工具：双门禁＋Approval指纹＋Outcome Unknown＋Artifact hash。
- 数据：secrets不入事件正文；Artifact可加密；个人知识域默认委员不可见。

### 11.5 数据库与事件

SQLite WAL＋外键＋唯一约束＋事务；组织事件和Run事件分表/分库文件均可，先分表同库但逻辑分离；`VACUUM INTO`＋Artifact清单备份；恢复演练必须进CI。

### 11.6 前端与交互

先提供Root控制台、组织树、Meeting/Decision、Mandate/Task、Run/Audit五个页面；不先做复杂会议UI。

### 11.7 外部依赖关系

```mermaid
flowchart LR
  subgraph Core[Committee自研]
    Org[Organization Core]
    Meet[Meeting Service]
    Mandate[Mandate Service]
    Gateway[Tool Gateway]
    Audit[Audit Service]
    Know[Knowledge Service]
  end
  Org --> Meet
  Meet --> Mandate
  Mandate --> Gateway
  Gateway --> Audit
  Org --> Know
  Mandate --> Adapt[Runtime Adapter API]
  Adapt --> MyA[my-agent Runtime]
  Adapt --> Fake[Fake CLI Runtime]
  Adapt -. later .-> OH[OpenHands/ACP]
  Adapt -. later .-> LG[LangGraph]
  Gateway --> MCP[MCP Servers]
```

## 12. 第一版MVP范围

包含：

1. Org Store＋单Writer＋Projection＋备份恢复。
2. Root Principal＋Root Charter＋SovereignDirective本地确认。
3. 中央/子Committee、Member、Membership、RoleAssignment。
4. Mandate＋双门禁＋Tool Gateway。
5. Meeting最小状态机＋确定性Vote→Decision→Mandate。
6. my-agent Runtime Adapter＋fake Runtime。
7. central只读导入Artifact dry-run。

不包含：

- Paperclip/Trinity整仓集成。
- LangGraph/Temporal/Restate/DBOS/OPA/Cedar/OpenFGA默认依赖。
- 多节点组织写。
- 完整会议UI。
- 通用向量数据库。
- 真实Root激活。

## 13. 技术验证与PoC清单

| 编号 | PoC | 目的 | 风险 |
|---|---|---|---|
| POC-01 | SQLite Org Store | 验证事务、唯一约束、projection重建、备份恢复 | 中 |
| POC-02 | Single Writer Lock | 防双写 | 低 |
| POC-03 | Root确认 | 验证fresh challenge/action hash/revision | 高 |
| POC-04 | 双门禁Tool Gateway | 防组织越权与技术越权 | 高 |
| POC-05 | my-agent Runtime Adapter | 复用现有Runtime | 中 |
| POC-06 | Fake CLI Runtime | 验证Adapter合同 | 低 |
| POC-07 | OpenHands/ACP只读探针 | 评估外部Agent接入 | 中，需要隔离运行方案 |
| POC-08 | Meeting计票 | 确定性决议 | 高 |
| POC-09 | Artifact hash/恢复 | 档案一致性 | 中 |
| POC-10 | central导入dry-run | 防误判历史资料 | 中 |

## 14. 用户待决事项

1. Root Principal的唯一身份名称、凭据保管方式、是否允许远程Sovereign。
2. Root保留事项和中央/总委员长默认权限。
3. 创始中央委员会及创始Member名单。
4. 正式会议制度是否先以`candidate/test_only`存在。
5. Committee仓库许可、是否继续零第三方运行时依赖作为硬约束。
6. 是否批准后续隔离运行Paperclip/Trinity/OpenHands PoC。
7. 旧系统冻结点：my-agent功能冻结、central正式判断冻结的触发条件。
8. Vagaris是否需要进一步法律/商标/来源调查。

## 15. 最终问题逐项回答

1. **Paperclip是否值得作为核心基础？** 不值得。它是最佳运行参考和Adapter/审批/审计/身份借鉴对象，但Company＋汇报树＋Approval体系与Committee组织制度冲突。**[源码/判断]**
2. **Trinity是否值得用于底层Runtime？** 不作为唯一底层Runtime；其Runtime抽象、容器、guardrail和审计值得借鉴，可作为可选参考或外部后端。**[源码/判断]**
3. **Vagaris是否证据成熟？** 不足。官网和npm发布物存在，但公开平台源码缺失且与Paperclip同源痕迹明显；只跟踪。**[源码/发布物/判断]**
4. **Moise/JaCaMo哪些模型进入领域设计？** Group→Committee、Role→RoleDefinition、RolePlayer→RoleAssignment、Mission→Mandate/WorkMission、Norm→Obligation/Permission、Goal/Plan→Goal/Plan、OE→Org Projection；不引入Java运行库。**[源码/判断]**
5. **OrgAgent和MetaGPT带来的经验？** 分层规划/执行/审查和SOP角色产物可以提高可追溯性与成本效率；它们不是组织治理。**[论文/判断]**
6. **Committee是否自行实现Runtime？** 不实现通用Runtime；自己控制Run登记、组织授权、Tool Gateway、事件和恢复。**[判断]**
7. **是否采用统一Runtime Adapter？** 是，必须。**[源码/判断]**
8. **权限系统完全自主还是采用OPA/Cedar/OpenFGA？** MVP自主实现结构化默认拒绝双门禁；保留PolicyEvaluator接口，P1后评估Cedar/OPA。**[源码/判断]**
9. **组织事件、任务持久化和恢复可借鉴什么？** Paperclip Activity/Heartbeat/Adapter恢复、my-agent Runtime 2.0、Temporal/DBOS恢复语义、SARC spec-trace对应；MVP用SQLite实现。**[源码/判断]**
10. **哪些能力不值得重做？** 模型适配、通用Agent Loop、MCP Client、ACP CLI、通用Workflow恢复、检索、Trace框架、前端基础设施。**[判断]**
11. **哪些必须自己掌握？** Root、Charter、Committee、Membership、Role、Mandate、Meeting/Decision、组织权限、责任链、组织事件和档案。**[判断]**
12. **my-agent哪些模块值得迁移？** Runtime事件/Projection/Mutation、Approval绑定、Action Executor、Context Scope、Model Client、MCP白名单、Trace思想、测试方法；以“读源码后重写/抽取”方式迁移，不整体搬仓库。**[源码/判断]**
13. **central哪些资料进入新知识系统？** decisions/notes/install中有长期价值的判断、研究、机器台账进入Artifact；temp只做备份来源；`design-master-draft.md`归为专题设计Artifact而非架构依据。**[本地检查/判断]**
14. **MVP技术路线？** Windows本地Node26＋零第三方运行时依赖＋SQLite WAL＋Org/Run事件分离＋Artifact＋单Writer＋my-agent Adapter＋双门禁＋最小会议原型。**[事实/判断]**
15. **第一轮最小技术验证？** Org Store、双门禁＋my-agent Adapter、Meeting确定性计票三个PoC。**[判断]**

## 16. 参考资料与原始链接

### 项目仓库

- Paperclip：`https://github.com/paperclipai/paperclip`（MIT；关键文件见第3.1节）
- Trinity：`https://github.com/Abilityai/trinity`（Apache-2.0）
- Vagaris：`https://vagaris.org/`、`https://github.com/vagarylabs/homebrew-vagaris`、npm`@vagarylabs/vagaris@0.3.3`
- Moise：`https://github.com/moise-lang/moise`（LGPL-3.0）
- JaCaMo：`https://github.com/jacamo-lang/jacamo`（LGPL-3.0）
- MetaGPT：`https://github.com/FoundationAgents/MetaGPT`（MIT）
- ChatDev：`https://github.com/OpenBMB/ChatDev`（Apache-2.0）
- CAMEL：`https://github.com/camel-ai/camel`（Apache-2.0）
- AgentVerse：`https://github.com/OpenBMB/AgentVerse`（Apache-2.0）
- LangGraph：`https://github.com/langchain-ai/langgraph`（MIT）
- Microsoft Agent Framework：`https://github.com/microsoft/agent-framework`（MIT）
- OpenAI Agents SDK：`https://github.com/openai/openai-agents-python`（MIT）
- Google ADK：`https://github.com/google/adk-python`（Apache-2.0）
- OpenHands：`https://github.com/OpenHands/OpenHands`、`https://github.com/OpenHands/software-agent-sdk`（MIT）
- MCP：`https://github.com/modelcontextprotocol/modelcontextprotocol`
- A2A：`https://github.com/a2aproject/A2A`（Apache-2.0）
- ACP：`https://github.com/agentclientprotocol/agent-client-protocol`（Apache-2.0）
- OPA：`https://github.com/open-policy-agent/opa`（Apache-2.0）
- Cedar：`https://github.com/cedar-policy/cedar`（Apache-2.0）
- OpenFGA：`https://github.com/openfga/openfga`（Apache-2.0）
- SARC：`https://github.com/besanson/sarc-governance`（Apache-2.0）
- Temporal：`https://github.com/temporalio/temporal`（MIT）
- Restate：`https://github.com/restatedev/restate`（BSL1.1）
- DBOS：`https://github.com/dbos-inc/dbos-transact-ts`（MIT）
- OpenTelemetry JS：`https://github.com/open-telemetry/opentelemetry-js`（Apache-2.0）

### 论文

- OrgAgent：`https://arxiv.org/abs/2604.01020`（本轮经ar5iv读取）
- Generative Agents：`https://arxiv.org/abs/2304.03442`，DOI`10.1145/3586183.3606763`
- MetaGPT：`https://arxiv.org/abs/2308.00352`
- ChatDev：`https://arxiv.org/abs/2307.07924`
- CAMEL：`https://arxiv.org/abs/2303.17760`
- AgentVerse：`https://arxiv.org/abs/2308.10848`
- SARC：`https://arxiv.org/abs/2605.07728`

### 本地证据

- `C:\tools\my-agent` HEAD `cfd52d0`；Runtime 2.0相关源码与测试。
- `C:\central` HEAD `b1c505f`；`committee/decisions`、`notes`、`install`只读盘点。
- Node `v26.13.1` `node:sqlite`探针：SQLite3.54.1、WAL、外键、事务、FTS5、JSON、`VACUUM INTO`可用。

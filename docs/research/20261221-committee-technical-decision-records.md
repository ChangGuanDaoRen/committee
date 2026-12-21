# Committee 技术决策记录（TDR草案，2026-12-21）

> 日期：2026-12-21（UTC+08）
> 性质：研究形成的建议决策，尚未经用户批准。正式批准后转化为`docs/adr/`或实施任务。
> 证据标记：源码 / 文档 / 论文 / 判断。

## TDR-001：组织治理内核必须自主开发

- 状态：建议。
- 决策：Committee自己实现Organization Core、Root Charter、SovereignDirective、Committee、Meeting、Proposal、Vote、Decision、Mandate、Membership、RoleAssignment、Delegation、Commitment、Evidence和Responsibility链。
- 依据：
  - Paperclip源码证明它管理Company/Agent/Issue/Approval/Heartbeat/Activity，但`companies.ts`、`agents.ts`、`approvals.ts`没有委员会、正式会议和根治理模型（源码）。
  - Moise源码证明Role/Group/Mission/Norm可形式化组织约束，但它不是LLM Agent Runtime，也没有用户Root Charter（源码）。
  - 现有Runtime项目（LangGraph、OpenAI、Google、Microsoft、OpenHands）都不提供组织治理内核（源码/文档）。
- 替代：以Paperclip或Trinity为基础二开。拒绝原因：Company/汇报树/用户Board与多级委员会制度冲突，改造成本高于独立内核。
- 边界：组织内核不自己实现通用Agent Loop和模型供应商适配。
- PoC：P0-0/P0-1组织事件存储与单Writer。
- 风险：自研成本高；通过缩小MVP控制。

## TDR-002：采用混合式路线D，自研组织内核＋统一Runtime Adapter＋选择性外部组件

- 状态：建议。
- 决策：Committee核心治理自研；Agent Runtime通过统一Adapter接入my-agent、Trinity参考实现、OpenHands SDK/Agent Server/ACP、LangGraph或其他执行环境；模型、MCP、可观测性、检索通过接口接入。
- 依据：Paperclip的Adapter目录与`adapter-utils/src/types.ts`、`packages/adapters/AUTHORING.md`提供成熟的Adapter接口与“no-remote-git”跨Run持久化合同（源码/文档）；Trinity的`runtime_adapter.py`证明多CLI Runtime可以抽象为能力集合（源码）；OpenHands SDK/ACP证明外部Agent协议可作为后端（源码/官方文档）。
- 替代A：完全自主Runtime。拒绝原因：会重复建设模型、工具、MCP、恢复和成本控制。
- 替代B：以Paperclip为基础。拒绝原因：组织模型自由度不足。
- 替代C：单一Runtime。拒绝原因：长期绑定上游且不能支持多类委员/环境。
- PoC：Runtime Adapter最小合同＋my-agent适配器＋只读OpenHands/ACP探针。

## TDR-003：权限采用结构化默认拒绝的双门禁，MVP不引入OPA/Cedar/OpenFGA

- 状态：建议。
- 决策：一次真实工具执行必须同时通过Organization Policy Gate（Mandate/Decision/Role/Membership/Root保留事项）和Technical Tool Gate（工具、资源、参数、数据域、风险）。MVP用固定字段、枚举、RBAC＋结构化ABAC＋Mandate子集证明＋撤销链实现，不引入通用Policy DSL；同时保留`PolicyEvaluator`接口，P1后评估Cedar/OPA sidecar。
- 依据：my-agent已有本地Action Policy、Approval指纹和permission snapshot（源码）；Paperclip有PermissionGrant与Authorization服务但仍是Company/Agent模型（源码）；Cedar更适合结构化实体和层级，但Rust/Node集成需要PoC（源码/文档）；OPA是成熟PDP但组织Mandate语义不匹配（文档）。
- 替代：OPA完全接管。拒绝原因：PDP不负责Mandate生命周期、决议一致性和组织事件权威。
- PoC：双门禁单测＋负例＋人工审批绑定。

## TDR-004：MVP持久化用SQLite WAL＋不可变组织事件＋Artifact文件＋Outbox

- 状态：建议。
- 决策：Committee使用Node 26内置`node:sqlite`（本轮实测SQLite3.54.1、WAL、外键、FTS5、JSON、`VACUUM INTO`可用），建立两个分离的事实域：Organization Event/Projection和Runtime Run/Event Projection；大Artifact存文件并记录SHA-256；跨子系统副作用通过Outbox。
- 依据：本地探针已验证；my-agent Runtime 2.0已证明Event Log＋Projection＋Owner fencing可行，但Paperclip/Temporal/DBOS说明不要靠内存队列（源码）；Restate能力匹配但BSL1.1（许可证）。
- 替代：直接采用Temporal。拒绝原因：部署重、组织事务和本地单Writer先用SQLite即可。
- 替代：纯JSONL。拒绝原因：组织查询、唯一约束、事务和恢复复杂。
- PoC：组织事件存储、projection重建、尾部损坏隔离、备份恢复演练。

## TDR-005：统一Runtime Adapter是组织授权边界，不只是进程启动器

- 状态：建议。
- 决策：定义`RuntimeAdapter`最小接口：`describeCapabilities / prepare / startRun / resumeRun / cancelRun / getResult / inspectRun / streamEvents / attestIdentity / collectArtifacts / estimateCost`。所有外部Runtime必须接收Committee构造的InvocationContext，不能自行读取组织身份或绕过Tool Gateway。
- 依据：Paperclip Adapter有`AdapterExecutionResult`、Usage、成本、恢复信息和错误分类（源码）；Trinity `AgentRuntime`抽象包含execute/configure_mcp/is_available/headless（源码）；OpenHands SDK包含Agent、Conversation、Event、Confirmation、MCP、ACP（源码）。
- PoC：实现my-agent Adapter＋假Runtime＋OpenHands/ACP只读连通性验证。

## TDR-006：工具执行统一进Tool Gateway

- 状态：建议。
- 决策：所有工具调用经过Committee Tool Gateway；Gateway做技术参数schema校验、组织授权检查、风险分类、Approval/Interruption、Artifact捕获、审计事件和重放防护。外部Runtime不得直接暴露宿主工具。
- 依据：SARC的PAG/ATM/PAA/ER提供执行点分层（论文＋源码）；my-agent已有Action Executor/Approval绑定（源码）；OpenHands有ConfirmationPolicy/SecurityAnalyzer（源码）；Paperclip有Tool Access与审批（源码）。
- PoC：write/edit/process_run三类工具双门禁与审批指纹。

## TDR-007：Agent身份采用长期身份＋短期运行证明分离

- 状态：建议。
- 决策：Member拥有长期AgentIdentity（Ed25519或等效），每个Run/Invocation由Committee签发短期Proof，绑定runId、memberId、membershipId、mandateId、taskId、fingerprint、expiry；Runtime只能携带Proof，不能导出组织身份。
- 依据：Paperclip已有Ed25519 agent identity文档与实现（源码）；Trinity有per-agent token和AAuth原型（源码）；Paperclip也警告私钥交给受信Runtime主机即代表信任边界扩大（文档）。
- PoC：身份签发、验证、过期、撤销、跨Runtime证明。
- 风险：第一版不做完整跨系统Workload Identity，先本地Proof。

## TDR-008：会议采用独立生命周期，不混入Chat或Runtime Run

- 状态：建议。
- 决策：Meeting是组织领域对象，具有召集、议程、法定人数、讨论、表决、决议、Minutes、归档和后续WorkRequest；Chat/Run只是会议可能产生的执行证据或意见来源。
- 依据：Paperclip/Trinity只有Approval/Ask，不等于会议（源码）；OrgAgent的Compliance是格式控制，不是组织决议（论文）；没有外部项目提供正式会议模型（源码/文档）。
- PoC：Meeting状态机＋确定性计票＋Decision生成。
- 风险：规则复杂；用candidate/test_only配置防止提前制度化。

## TDR-009：知识系统分域，不把central当组织档案库

- 状态：建议。
- 决策：建立六类知识域：个人私有知识、成员个人记忆、成员在某委员会的职务记忆、委员会公共知识、正式组织档案、运行日志/Trace。`C:\central`导入为个人/工程知识Artifact，不自动转为组织Decision。
- 依据：Generative Agents证明个人长期记忆由Observation/Planning/Reflection组成（论文）；central当前混合决策、方案、审计、临时文件和设计母本（本地源码检查）。
- PoC：central只读盘点→Artifact分类dry-run。

## TDR-010：旧项目分阶段冻结，不删除

- 状态：建议。
- 决策：my-agent停止新增组织治理功能，保留为Runtime/工具适配资产；central停止新增正式组织判断，保留为知识与档案导入源；Committee未完成P0验收前不冻结旧系统。
- 依据：my-agent Runtime已稳定（本地HEAD与测试历史）；Paperclip/OpenHands/Trinity提供可借鉴但不覆盖组织内核的外部实现；旧系统仍是当前可用生产环境。
- PoC：只读映射与Adapter可行性验证。
- 风险：双系统长期并存导致事实分叉；需要迁移门。

## TDR-011：MCP/A2A/ACP分工

- 状态：建议。
- 决策：MCP用于工具/资源访问；ACP用于外部编码Agent CLI接入；A2A用于未来跨组织Agent互操作，不作为MVP必要项。
- 依据：MCP specification是工具协议（文档/Schema）；ACP官方仓库和OpenHands文档证明Claude Code/Codex/Gemini/Pi/OpenCode可接入（文档）；A2A关注opaque agent互操作（文档）。
- 边界：任何协议都不携带组织授权；授权由Committee Tool Gateway与Runtime InvocationContext证明。

## TDR-012：追踪采用自定义Span模型＋OTel适配层

- 状态：建议。
- 决策：MVP保持Node零第三方运行时依赖，定义内部Span/Event模型；导出接口预留OpenTelemetry JSON/OTLP适配，不直接依赖OTel SDK。
- 依据：my-agent已有Trace span（源码）；OpenTelemetry JS成熟但会引入依赖（文档）；外部Runtime通常自带tracing（源码）。
- 替代：直接接入OTel。拒绝原因：MVP依赖边界与Windows一致性。

## TDR-013：第一版不引入Temporal/Restate/DBOS

- 状态：建议。
- 决策：第一版用SQLite事务、Outbox、IdempotencyKey、Run lease/recovery实现可靠工作流；Temporal/Restate/DBOS只作为后续扩展评估。
- 依据：Temporal/Restate/DBOS功能成熟（文档），但前两者服务部署重，Restate许可证不合适；DBOS需要Postgres。Committee当前需要Windows本地可控与零第三方运行时依赖。
- 触发重评：跨进程/多主机任务、长期会议阶段、分布式Outbox消费者成为正式需求。

## TDR-014：Vagaris暂缓采用并跟踪

- 状态：建议。
- 决策：不将Vagaris作为依赖或二开基础；仅记录官网/CLI发布物证据并继续跟踪公开源码、作者关系、商标和与Paperclip关系。
- 依据：`vagarylabs` GitHub组织没有组织平台源码；npm包声明MIT和源码仓库`Cramraika/vagris`但当前GitHub 404；发布物与Paperclip存在明显同源字段（源码/发布物）。
- 风险：来源链与商标/版权归属未核实。

## TDR-015：Paperclip不做核心基础，但保留三种接触方式

- 状态：建议。
- 决策：不整仓fork；优先通过只读研究＋可选外部系统PoC＋抽Adapter/审批/审计思想使用它。
- 依据：源码体量约2万文件、19786个tree blob（本轮Git Tree）；数据库为PostgreSQL/drizzle；Node要求24.11；组织模型是Company＋Agent汇报树＋Issue＋Approval＋Heartbeat（源码）。
- 可复用点：Adapter合同、Usage/cost、Approval/Decision effect、ActivityLog、Agent身份、no-remote-git工作区持久化、heartbeat recovery。
- 不可直接复用点：Company/Project/Agent/Role默认权限/Decision/Board。

## TDR-016：Trinity不作为唯一Runtime，但保留为可选参考实现

- 状态：建议。
- 决策：Trinity的容器Runtime和guardrail思想用于Runtime Adapter与Tool Gateway设计；不直接依赖它的Docker/Python后端。
- 依据：Apache-2.0，RuntimeAdapter、per-agent token、guardrail、retained results、per-agent git memory等均有源码；但Docker中心、Windows原生、组织模型不匹配。
- PoC：阅读级静态审查已完成；若需要实机验证，提出隔离方案。

## TDR-017：MVP候选Runtime优先级

- 状态：建议。
- 决策顺序：
  1. my-agent Adapter（可控、已有Runtime 2.0、Windows/Node26一致）。
  2. 简单Process/CLI Adapter（可控假Runtime，用于PoC）。
  3. OpenHands SDK/Agent Server/ACP Adapter（只读探针后评估）。
  4. LangGraph或其他Python Runtime Adapter（仅在有明确需求时）。
- 依据：本地约束、证据成熟度、许可证、依赖边界。
- PoC：前三个各完成一次假模型/假工具Run。

## TDR-018：中央迁移采用“组织事实先行，历史文件后归档”

- 状态：建议。
- 决策：不把`central/committee/decisions`自动导入Decision；先建Artifact＋Source＋ImportRecord，标注historical/personal/engineering/test，由用户Root确认后选择性转成组织档案。
- 依据：`design-master-draft.md`实际是“钒”视觉设计母本，不能误当架构文件（本地只读检查）；decisions目录含大量个人方案/审计/运维记录（本地只读检查）。
- PoC：导入dry-run报告。

## TDR-019：Committee代码边界

- 状态：建议。
- 决策：MVP目录建议：
  - `kernel/org/`：组织领域、事件、权限、会议、Mandate、Root。
  - `kernel/run/`：最小运行调用与事件关联。
  - `kernel/adapters/`：Runtime/Tool/Model/MCP/ACP适配接口与实现。
  - `kernel/persistence/`：SQLite、事务、Artifact、Outbox。
  - `server/`：本地API与认证。
  - `public/`：最小用户界面。
  - `docs/`、`tests/`。
- 依据：my-agent边界和Paperclip/Trinity/OpenHands的项目结构证据。
- 风险：过早复刻Paperclip体量；MVP先限制模块数。

## TDR-020：外部依赖白名单原则

- 状态：建议。
- 决策：MVP保持零第三方运行时依赖；任何外部Runtime/Policy/Trace组件均以进程外/可选包存在，不进入核心启动路径。
- 依据：用户长期约束与my-agent实践；Restate许可证和大型框架依赖风险。
- 例外：文档生成/测试工具可用devDependency；不得影响运行时。

# Committee 项目能力比较矩阵（2026-12-21）

> 日期：2026-12-21（UTC+08）
> 证据说明：**[源码]**直接读了仓库源码/Schema/测试；**[文档]**只读了官方文档/官网/README；**[论文]**来自论文原文或ar5iv镜像；**[判断]**是研究结论。
> 状态口径：完整实现 / 部分实现 / 文档或设计 / 不支持 / 无法确认。
> 活跃度时间均按GitHub API在2026-12-21读到的`pushed_at`或最近commit；发布版本按仓库VERSION、PyPI或npm元数据。没有二次运行第三方项目。

## 1. 分类总览

| 类别 | 项目 | 主要问题 | Committee相关性 | 初步采用方式 |
|---|---|---|---|---|
| A.接近的AI组织平台 | Paperclip | 管理多个AI Agent的公司：OrgChart、目标、任务、预算、审批、Activity、多Runtime Adapter | 最高：源码证明接近80%的运行基础设施 | 不作为组织内核；作为Adapter/审批/审计/任务运行参考，可对接或抽模块 |
| A.接近的AI组织平台 | Trinity | 多CLI Agent生产运行：容器、部门/角色/汇报线、门禁、审计 | Runtime层参考很高；组织内核弱 | 作为Runtime Adapter参考，不作为组织权威 |
| A.接近的AI组织平台 | Vagaris | 与Paperclip高度同源迹象；公开CLI发布物 | 公开性/来源链不足 | 暂缓采用；继续跟踪，不把官网文案当源码事实 |
| B.多Agent协作框架 | MetaGPT | SOP/角色/动作/消息/Environment/Team | 工作流设计参考价值高 | 作为Meeting/WorkRequest工作流参考，不引入框架 |
| B.多Agent协作框架 | ChatDev | 软件公司角色对话链；新版转向YAML节点工作流 | 只保留阶段化协作思想 | 理论借鉴 |
| B.多Agent协作框架 | CAMEL | 角色扮演/Workforce/消息 | 偏研究与框架，非组织 | 理论借鉴 |
| B.多Agent协作框架 | AgentVerse | 组队与协作规则；最近commit为2024-09-09 | 活跃度低 | 不采用 |
| D.传统组织模型 | Moise | OS三分：SS/FS/NS；Role、Group、Mission、Norm | 领域概念价值最高之一 | 借鉴映射，不引入Java运行时 |
| D.传统组织模型 | JaCaMo | Agent+Environment+Organisation整合；依赖Moise | 概念整合参考 | 借鉴，不引入 |
| C.Agent Runtime | LangGraph | 图式Agent、checkpointer、interrupt、恢复 | 状态恢复机制强；组织治理无关 | 作为Runtime恢复参考或可选Adapter后端；MVP不依赖 |
| C.Agent Runtime | Microsoft Agent Framework | Agent/Workflow/Checkpoint/MCP/可观测性 | 覆盖面很广，但重 | 研究其Workflow checkpoint与HITL；MVP不依赖 |
| C.Agent Runtime | OpenAI Agents SDK | Run/Session/Interrupt/MCP/Guardrail | 轻量但围绕OpenAI生态 | 不作为核心；可借RunState/HITL思想 |
| C.Agent Runtime | Google ADK | Session/SQLite/Interrupt/Replay/A2A/MCP | 架构完整但依赖Google生态 | 不作为核心；可借Session事件索引思想 |
| C.Agent Runtime | OpenHands SDK/Agent Server | SDK＋Agent Server＋事件＋确认＋MCP＋ACP多Agent | 多Runtime参考强 | 作为OpenHands/ACP Adapter候选 |
| E.权限与安全 | OPA | 通用PDP，Rego | 技术门禁可借接口；组织门禁不交给Rego | 不内嵌MVP；保留sidecar评估 |
| E.权限与安全 | Cedar | 结构化策略语言，实体/层级强 | 比OPA更贴近RBAC/ABAC | 不作为MVP依赖；P1后评估内嵌/评估器 |
| E.权限与安全 | OpenFGA | Zanzibar式关系授权 | 组织层级/关系图有用，但不是Mandate/Decision语义 | 不作为权威组织权限；保留关系索引启发 |
| E.权限与安全 | SARC | 运行时约束规格＋PAG/ATM/PAA/ER＋审计Trace | 对“执行约束规格化”非常有用 | 借四层执行点，不采用包 |
| F.工作流/持久化 | Temporal | Durable Execution | 成熟但部署重、与Node零依赖目标冲突 | MVP不采用；P2后再评估 |
| F.工作流/持久化 | Restate | Durable Execution＋状态/事件/Trace | 能力匹配，但BSL1.1 | MVP不采用；许可证不适合默认依赖 |
| F.工作流/持久化 | DBOS Transact TS | Postgres-backed durable workflow | Node/TS贴合，但需要Postgres | MVP不采用；可作为未来队列参考 |
| G.记忆 | Generative Agents | Observation/Planning/Reflection长期记忆 | 委员个人记忆分层参考 | 借鉴，不直接迁移模拟代码 |

## 2. 能力矩阵（核心项目）

说明：`完整`=源码/Schema证明；`部分`=代码/文档可见但不完整；`文档`=只有文档；`不支持`=未发现；`未知`=公开证据不足。

| 项目 | 组织架构 | 主体身份 | 成员关系 | 权力结构 | 根治理 | 章程制度 | 会议 | 提案/表决/决议 | 任务/委派 | Runtime | 工具执行/权限 | 审计 | 记忆/档案 | 恢复 | 扩展 | 本地部署 | 许可证 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Paperclip | 部分：Company＋reportsTo汇报树＋Project | 完整：Agent持久身份，Ed25519身份文档 | 部分：CompanyMembership/AgentMembership | 部分：PermissionGrant、Role默认 | 不支持：没有独立用户Root Charter | 部分：公司策略、Budget、IdentityPolicy | 不支持 | 部分：Approval/Decision由用户决定，非会议 | 完整：Issue/Goal/Heartbeat/HeartbeatRun | 完整：Adapter管理多Runtime | 部分：Adapter/Authorization/Tool Access；非委员会门禁 | 完整：ActivityLog＋HeartbeatRunEvent | 部分：Document/WorkProduct | 部分：heartbeat recovery、budget brake、lock | 完整：Adapter/Plugin/API | 支持，embedded Postgres/Node | MIT |
| Trinity | 部分：Department/Role/Grid/汇报线 | 完整：Agent容器＋配置＋git memory | 部分：Agent ownership/sharing | 部分：owner/admin、operator queue、gated skill | 不支持：没有用户Root独立制度 | 不支持正式Charter | 不支持 | 部分：Ask/Approval卡片，非决议 | 部分：task/schedule/operator queue | 完整：Claude/Codex/Gemini/OpenCode容器Runtime Adapter | 部分：guardrail/skill gate/tool access | 完整：audit DB＋activity＋guardrail events | 完整：git-versioned memory、retained results | 部分：schedule lease、jsonl recovery | 完整：Runtime Adapter/MCP/A2A | Docker依赖，非Windows原生 | Apache-2.0 |
| Vagaris | 部分：README/SBOM显示与Paperclip同类架构 | 未知：源码不可得 | 未知 | 未知 | 不支持 | 未知 | 不支持 | 未知 | 部分：发布物含Issue/Approval/Heartbeat字段 | 部分：CLI＋server包发布 | 未知 | 部分：README/SBOM证据 | 未知 | 未知 | CLI＋npm，源码仓库未公开 | MIT发布包 | 源代码公开性待核实 |
| MetaGPT | 不支持正式组织实体 | 部分：Role持久定义 | 部分：Team组合 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 部分：Action/Team工作流 | 部分：Python框架运行LLM角色 | 部分：Environment/Tool | 部分：日志/消息 | 部分：memory模块 | 部分 | 框架/API | Python依赖 | MIT |
| ChatDev | 不支持 | 部分：YAML/Agent节点 | 部分：workflow编排 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 部分：软件角色链 | 部分：新版YAML工作流运行时 | 部分：MCP/tool | 部分 | 部分：memory节点 | 部分 | 框架/API | Python依赖 | Apache-2.0 |
| CAMEL | 不支持 | 部分 | 部分：Workforce | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 部分：Worker/Task | 部分 | 部分 | 部分 | 部分 | 部分 | 框架/API | Python依赖 | Apache-2.0 |
| AgentVerse | 不支持 | 部分 | 部分：规则化小组 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 部分 | 部分 | 部分 | 部分 | 部分 | 部分 | 框架/API | Python依赖 | Apache-2.0 |
| Moise | 完整：SS中Group/Role/Link/Cardinality | 不支持Agent实现；只管OEAgent实例 | 完整：RolePlayer/MissionPlayer/OE | 完整：Norm(obligation/permission)＋Mission＋Role | 不支持 | 完整：OS=SS/FS/NS | 不支持 | 不支持 | 完整：Mission/Goal/Scheme | 不支持：不是LLM Runtime | 部分：Norm enforcement by ORA4MAS | 部分：OE可追溯 | 部分：XML/OS档案 | 不支持现代恢复 | Java库/XML/Prolog | 本地JVM | LGPL-3.0 |
| JaCaMo | 部分：整合Agent/Environment/Organisation | 部分：Jason Agent | 完整：Moise OE | 部分：Moise Norm | 不支持 | 完整：Moise OS | 不支持 | 不支持 | 部分：Goal/Mission | 部分：BDI Agent Runtime | 部分：Environment/Artifact | 部分 | 部分 | 部分 | Java/Gradle | 本地JVM | LGPL-3.0 |
| LangGraph | 不支持 | 部分：graph thread/run identity | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 部分：workflow node | 完整：Pregel＋Checkpointer＋Interrupt | 部分：Tool/Subgraph，权限归调用方 | 部分：Store/Checkpoint，不是组织审计 | 部分：Store memory | 完整：checkpoint/resume | 库/API | Python依赖 | MIT |
| Microsoft Agent Framework | 不支持 | 部分：Agent | 部分：Workflow组合 | 不支持 | 不支持 | 不支持 | 不支持 | 部分：RequestInfo/HITL | 部分：Workflow/Agent | 完整：Agent/Workflow/MCP/Otel | 部分：MCP/Tool middleware | 部分：OTel | 部分：Sessions/Memory | 完整：WorkflowCheckpoint | 库/API/多语言 | Python/.NET，较重 | MIT |
| OpenAI Agents SDK | 不支持 | 部分：Agent/Run/Session | 部分：Handoff | 不支持 | 不支持 | 不支持 | 不支持 | 部分：Tool approval interruption | 部分：Run/Tool | 完整：Runner/Session/MCP/Guardrail/Sandbox | 部分：Approval/MCP allowlist/Sandbox | 部分：Tracing/Events | 部分：Session memory | 部分：RunState resume | 库/API | Python依赖，OpenAI生态倾向 | MIT |
| Google ADK | 不支持 | 部分：Agent/Invocation/Session | 部分：Agent组合 | 不支持 | 不支持 | 不支持 | 不支持 | 部分：ToolConfirmation/OpenInterrupt | 部分：Workflow/Replay | 完整：Runner/Session/Event/Workflow/MCP/A2A | 部分：tool confirmation/credential | 部分：Event/Trace | 部分：Session/memory service | 部分：SQLite session/replay | 库/API | Python依赖，Google生态倾向 | Apache-2.0 |
| OpenHands SDK/Agent Server | 不支持 | 部分：Agent/Conversation | 部分：subagent/workspace | 不支持 | 不支持 | 不支持 | 不支持 | 部分：Confirmation/SecurityRisk | 部分：Conversation/Task/Subagent | 完整：SDK＋Agent Server＋ACP/Local/Remote | 部分：ConfirmationPolicy/SecurityAnalyzer/MCP | 部分：EventStore/Events | 部分：Conversation persistence | 部分：EventService/lease/RunSlot | SDK/API/ACP | Python/Node依赖 | MIT |
| OPA | 不支持 | 部分：Input identity | 不支持 | 部分：Policy Decision Point | 不支持 | 部分：policy documents | 不支持 | 不支持 | 不支持 | 不支持 | 完整：PDP；不含PEP强制 | 部分：Decision logs | 不支持 | 部分：服务恢复 | 服务/API/WASM | 部署依赖 | Apache-2.0 |
| Cedar | 不支持 | 完整：Entity/Principal | 部分：Entity hierarchy | 部分：policy/schema/validator | 不支持 | 部分：policy文件 | 不支持 | 不支持 | 部分：action/resource | 不支持 | 完整：结构化PDP；不含PEP强制 | 部分：analysis/validation | 不支持 | 部分 | Rust/Python/CLI | 部署依赖 | Apache-2.0 |
| OpenFGA | 不支持正式组织 | 部分：userset/object/relation | 完整：tuple关系 | 部分：relation/graph | 不支持 | 部分：authorization model | 不支持 | 不支持 | 部分：check/listObjects | 不支持 | 完整：关系查询；不含工具PEP | 部分：事件/日志 | 不支持 | 部分：DB恢复 | 服务/API | 部署依赖 | Apache-2.0 |
| SARC | 部分：constraint spec＋trace tree | 部分：agent/context | 不支持 | 部分：constraint＋authority intersection | 不支持 | 完整：Spec对象 | 不支持 | 不支持 | 部分：trace/action | 部分：prototype/adapters | 完整：PAG/ATM/PAA/ER四类执行点 | 完整：spec-trace correspondence＋hashchain | 部分：JSONL/SQLite store | 部分：store recovery | Python库/adapter | 本地Python | Apache-2.0 |
| Temporal | 不支持 | 部分：Workflow identity | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 完整：Workflow/Activity | 部分：durable execution infra | 不支持组织权限 | 部分：workflow history | 部分：history | 完整：server recovery | Go/多语言SDK | Go server | MIT |
| Restate | 不支持 | 部分：service/invocation identity | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 完整：durable promises/timers/invocation | 部分：durable execution infra | 不支持组织权限 | 部分：tracing/introspection | 部分：state | 完整：resume/recovery | 多语言SDK/server | server binary | BSL1.1 |
| DBOS TS | 不支持 | 部分：workflow id | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 完整：workflow/step/queue | 部分：Node/TS workflow infra | 不支持组织权限 | 部分：Postgres history | 部分：state rows | 完整：Postgres recovery | Node库/Postgres | Postgres | MIT |

## 3. 许可证与复用边界

| 项目 | 许可证 | 直接代码复用 | Adapter/API集成 | 读设计自行实现 | 风险 |
|---|---|---|---|---|---|
| Paperclip | MIT | 可，保留版权与许可文本；不建议整仓fork | 强烈建议优先 | 可 | 体量大、PostgreSQL/Node24/pnpm/turbo；上层公司模型固化，委员会模型需重写；依赖多，不能引入Committee零依赖MVP内核 |
| Trinity | Apache-2.0 | 可，保留版权与NOTICE | 建议作为Runtime后端参考/可选接入 | 可 | Docker中心、Python/Vue/Docker网络模型；Windows原生和零依赖目标冲突；企业版边界需确认 |
| Vagaris | npm声明MIT，源码仓库未公开 | 暂不复制 | 仅评估CLI/API | 可 | 来源链、商标、与Paperclip同源关系、公开仓库缺失；不能视为透明可审计开源项目 |
| MetaGPT | MIT | 可少量借鉴结构 | 不建议 | 可 | Python重依赖，SOP硬编码，不适合组织治理权威 |
| ChatDev | Apache-2.0 | 可 | 不建议 | 可 | 新版YAML节点化，和旧论文ChatDev已有差异；不适合作为委员会基础 |
| CAMEL | Apache-2.0 | 可 | 不建议 | 可 | 研究框架，依赖大 |
| AgentVerse | Apache-2.0 | 可 | 不建议 | 可 | 最近commit 2024-09-09，维护风险 |
| Moise | LGPL-3.0 | 不直接复制源码 | 不集成 | 强烈建议只借概念与XML语义 | Java/LGPL、BDI模型旧；不引入，但概念映射价值高 |
| JaCaMo | LGPL-3.0 | 不直接复制 | 不集成 | 只借概念 | 技术栈完全不同 |
| LangGraph | MIT | 可 | 可选Runtime后端 | 可 | Python依赖与Node MVP冲突；组织语义缺失 |
| Microsoft Agent Framework | MIT | 可 | 可 | 可 | 体量大、生态依赖、设计语言多；MVP过重 |
| OpenAI Agents SDK | MIT | 可 | 可 | 可 | OpenAI生态倾向；组织语义缺失 |
| Google ADK | Apache-2.0 | 可 | 可 | 可 | Google生态/Vertex/组件重；组织语义缺失 |
| OpenHands SDK/Agent Server | MIT | 可 | 强烈建议作为OpenHands/ACP Adapter候选 | 可 | Python/Node依赖、Agent Server版本快速演进；不是组织权威 |
| OPA | Apache-2.0 | 可 | 可选sidecar | 可 | Rego表达组织Mandate/决议语义不如定制内核；额外进程 |
| Cedar | Apache-2.0 | 可 | P1后评估 | 强烈建议参考 | Rust核心，Node集成要验证；不适合第一版零依赖 |
| OpenFGA | Apache-2.0 | 不复制 | 不作为MVP | 可借关系索引 | 关系授权≠组织Mandate；额外服务 |
| SARC | Apache-2.0 | 可借规格形状 | 可作为审计/测试适配参考 | 强烈建议 | 原型性质，论文明确未完成主流Runtime生产集成 |
| Temporal | MIT | 不复制 | 不作为MVP | 可 | Go server重；组织任务一致性应先在本地SQLite事务实现 |
| Restate | BSL1.1，4年后转Apache | 不作为默认依赖 | 不建议默认 | 可 | 不是开源OSI许可证；禁止提供Public Restate Platform Service，避免许可边界 |
| DBOS TS | MIT | 不复制 | 未来可选 | 可 | 需要Postgres；Committee MVP本地SQLite更贴合 |
| OpenTelemetry JS | Apache-2.0 | 可选 | 可 | 可 | MVP可先自定义Span→OTel适配层，避免直接依赖 |
| MCP specification | Apache-2.0（新贡献）＋部分旧MIT/CC-BY文档 | 不复制正文 | 强烈建议 | 可 | 许可过渡期，引用时注明版本与文件来源 |
| A2A | Apache-2.0 | 不复制 | 可选 | 可 | Agent互操作协议，不负责组织授权 |
| ACP | Apache-2.0 | 不复制 | 强烈建议作为CLI Agent接入候选 | 可 | 面向“编辑器/宿主到Agent CLI”，不是组织治理协议 |

## 4. 成熟度评分（1–5；分越高越好）

评分依据：功能完整度、源码质量、活跃度、测试、文档、安全性、可靠性、部署便利、扩展、许可证。不是Star数排名。

| 项目 | 功能 | 源码质量 | 活跃 | 测试 | 文档 | 安全 | 可靠 | 部署 | 扩展 | 许可 | 总评 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Paperclip | 5 | 4 | 5 | 4 | 4 | 4 | 4 | 3 | 5 | 5 | 4.2：工程证据最完整，但体量和耦合大 |
| Trinity | 4 | 4 | 5 | 4 | 5 | 4 | 4 | 3 | 4 | 5 | 4.0：Runtime/容器/门禁参考强；组织内核弱 |
| OpenHands SDK/Agent Server | 4 | 4 | 5 | 4 | 4 | 4 | 3 | 3 | 5 | 5 | 3.9：ACP/多后端Runtime参考强；组织语义无 |
| LangGraph | 4 | 4 | 5 | 4 | 5 | 3 | 4 | 4 | 4 | 5 | 3.9：状态恢复与图式编排成熟 |
| Microsoft AF | 4 | 4 | 5 | 4 | 4 | 4 | 4 | 3 | 5 | 5 | 4.0：企业框架完整但重 |
| Google ADK | 4 | 4 | 5 | 4 | 4 | 4 | 4 | 3 | 4 | 5 | 3.9：Session/Event/Replay完整；Google生态依赖 |
| OpenAI Agents SDK | 4 | 4 | 5 | 4 | 4 | 4 | 4 | 4 | 4 | 5 | 3.9：轻量；生态倾向明显 |
| Moise | 5 | 4 | 3 | 3 | 4 | 3 | 3 | 2 | 3 | 3 | 3.4：概念成熟、技术栈老、非LLM |
| JaCaMo | 4 | 4 | 3 | 3 | 4 | 3 | 3 | 2 | 3 | 3 | 3.3：整合概念高；技术栈不适合直接采用 |
| MetaGPT | 3 | 3 | 3 | 3 | 4 | 2 | 3 | 3 | 4 | 5 | 3.2：SOP/角色参考；不是组织内核 |
| ChatDev | 3 | 3 | 3 | 3 | 4 | 2 | 3 | 3 | 4 | 5 | 3.2：协作链参考；新版已变化大 |
| CAMEL | 3 | 3 | 4 | 3 | 4 | 2 | 3 | 3 | 4 | 5 | 3.2：研究/框架，非治理 |
| OPA | 4 | 5 | 5 | 4 | 5 | 5 | 5 | 3 | 5 | 5 | 4.3：PDP成熟；组织语义表达需另建 |
| Cedar | 4 | 5 | 5 | 4 | 4 | 5 | 4 | 3 | 4 | 5 | 4.0：结构化策略最贴近，但Node集成待PoC |
| OpenFGA | 4 | 5 | 5 | 4 | 5 | 5 | 5 | 3 | 4 | 5 | 4.2：关系授权成熟；不是Mandate |
| Temporal | 4 | 5 | 5 | 5 | 5 | 4 | 5 | 2 | 4 | 5 | 4.1：可靠执行成熟；部署/依赖过重 |
| Restate | 4 | 5 | 5 | 5 | 5 | 4 | 5 | 3 | 4 | 2 | 3.9：能力贴近但BSL许可证排除默认采用 |
| DBOS TS | 3 | 4 | 4 | 4 | 4 | 4 | 4 | 3 | 4 | 5 | 3.7：未来队列/恢复候选；当前需要Postgres |
| SARC | 3 | 4 | 3 | 4 | 4 | 4 | 3 | 4 | 3 | 5 | 3.5：架构/审计思想高；原型成熟度有限 |

## 5. 直接竞品与技术基础设施分界

| 类别 | 代表 | 对Committee的判断 |
|---|---|---|
| A.整体定位接近 | Paperclip、Trinity、Vagaris（待核实） | 值得深读/Adapter借鉴；没有一家提供Committee要求的Root Charter、中央委员会、多级委员会、正式会议和决议 |
| B.多Agent编排 | MetaGPT、ChatDev、CAMEL、AgentVerse | 提供角色/SOP/协作模式，不等于组织 |
| C.Agent Runtime | LangGraph、Microsoft AF、OpenAI Agents、Google ADK、OpenHands、Trinity | 提供Session/Run/Checkpoint/Interrupt/Tool/MCP/ACP能力；应由Adapter接入，不进组织内核 |
| D.组织理论 | Moise、JaCaMo、AGR、OperA | 提供Role/Group/Mission/Norm/Obligation语义；不能直接当现代LLM Runtime |
| E.权限安全 | OPA、Cedar、OpenFGA、SARC | 提供PDP/关系授权/约束规格；组织授权和Tool Gateway执行点仍归Committee |
| F.记忆知识 | Generative Agents、各Runtime memory | 提供个人记忆/反思机制；组织档案和个人知识必须分域 |
| G.工作流持久化 | Temporal、Restate、DBOS、OpenTelemetry | 提供Durable/Trace；MVP先用SQLite事务＋Outbox＋Artifact，不引入重服务 |

## 6. 明确不推荐采用清单

| 项目 | 原因 |
|---|---|
| AgentVerse | 最近commit 2024-09-09；维护活跃度低；概念可由MetaGPT/CAMEL覆盖 |
| Restate | BSL1.1不是开源许可证；个人Committee可以内部使用，但作为默认依赖会把未来分发/托管边界复杂化 |
| JaCaMo/Moise作为运行库 | Java/LGPL/BDI模型；只借概念，不纳入代码 |
| Paperclip整仓作为Committee基础 | 它的“Company＋汇报树＋用户Board”与Committee的“Root＋多级委员会＋会议/决议/Mandate”冲突；二开会被Company/Project/Agent/Heartbeat/Activity/Auth/Plugin体系深度耦合 |
| 任何单一大Runtime框架写入组织内核 | LangGraph/OpenAI/Google/Microsoft/OpenHands都各有优点，但组织内核必须能同时接入和替换它们 |

## 7. 研究检查过的本地旧项目版本

| 旧项目 | 本轮检查版本/状态 | 结论 |
|---|---|---|
| `C:\tools\my-agent` | HEAD `cfd52d0c917eca9f1e7c7ceb960fba8db2e61f52`；工作区仅有既有未跟踪`.bak`和`benchmarks/last-run.json` | 作为Runtime Adapter候选与领域实现资产来源；不直接作为Committee组织内核 |
| `C:\central` | HEAD `b1c505f`；`committee/decisions`、`notes`、`install`、`temp`结构已只读检查 | 作为个人/工程知识与历史Artifact导入源，不直接当正式组织数据库 |

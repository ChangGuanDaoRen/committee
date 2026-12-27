# Committee

> 一个以用户为最高治理主体、以中央委员会和多级委员会为组织结构、以多个独立智能主体为运行成员，并以正式组织制度、会议、决议、授权、任务和责任追踪为运行基础的智能组织系统。

当前状态：**POC-01 ~ POC-13 已实现；POC-13.2 审计 fail-closed 收尾后待验收。**
POC-12.3 建立 **Committee Native Agent Engine**：`src/agent-engine/` 自有 Agent Loop、Context Builder、Action Schema、Model Client、Tool Registry、Session/Event Journal/Checkpoint；旧 my-agent Runtime Adapter、专属测试/Demo 已退役；Runtime Supervisor 改为持久化异步（requestRun/dispatchRun/watchRun/waitForRun/cancelRun/inspectRun/reconcileRun）；WorkPackage 完成必须绑定独立 Review Record；Windows Parent 已用 Native Helper 独立验证 Worker Token/SID 与 Job 归属。
Windows 原生隔离组件本机 12/12 判据 PASS；`runtime-integration.json` 本机 `verificationLevel=parent-independent-win32`。但：真实模型商业 API **未调用**（Fake Provider only）；真实 Vault 写入 `live_write_not_verified`；Root 未注册；正式治理未激活；Production Import 锁定；`production_readiness = not_ready`；SQLite 未加密；Docker 安全验证 `DOCKER_INTEGRATION_NOT_RUN_OR_FAILED_OUT_OF_SCOPE`。POC-12.4 在 POC-12.3 基础上补齐 Parent-owned Agent Context、Model/Tool Invocation 事实关联、Checkpoint 真实恢复计划、原子 Admission/Dispatch Claim、WorkPackage Evidence Snapshot 与 Engine Bundle 白名单安装。POC-12.5 进一步完成 Context Resolver 身份绑定与 fail-closed、Request Fingerprint 事务内冲突裁决、Outbox Dispatch 不变量、Checkpoint v3（Action 持久化 + 跨进程 Agent Loop 恢复 + Tool Journal 对账）与异步 WorkPackage Evidence Finalization。POC-12.6 完成 Session API 权限收口、Parent-Owned 恢复事实、Deadline/Budget 连续性、Action Snapshot/Model Turn 不可变绑定、Evidence 事务一致性与 Readiness 证明来源校正。POC-12.7 完成 Session 内容独立授权、范围 Integrity、Run Deadline 持久化事实、Model Turn 结果证据不可变性与 Evidence 完整性/稳定 Hash 收口。POC-12.8 建立 Model/Usage Ledger/Session 逐请求对账、Tool Result 真 Hash/Ref 绑定、Session Integrity 深层关系校验与 Deadline/Authorization 诊断收口。POC-12.9 修复三事实源 fail-closed、请求级 Usage、按 Request ID 绑定 Provider、多 Run 聚合、Session Integrity 必需引用与 Tool 截断/损坏结果收口。 POC-13 完成委员会组织模型实体化：补齐 Agenda / AgendaItem / Resolution 实体，Role 语义键唯一与 Chair≠Authority、会议开启议程冻结绑定、Resolution→Mandate 依据链、Minutes 组织关联、WorkPackage 组织引用、Committee Overview 与关系完整性审计。全部使用合成组织 / 合成 Vault / Fake Provider / Process Sandbox test_only。POC-13.1 修复治理读写动作分离、统一 fail-closed 组织完整性审计、事件 payload 收紧、完成复核当前授权校验与旧库迁移测试，不新增功能、不改变 `production_readiness=not_ready`。POC-13.2 修复日期损坏 Mandate、Work Store 缺失/读取异常、范围孤儿与恢复跳过审计的 fail-closed 规则，并恢复 POC-13 组织完整性覆盖。

---

## 一、这是什么

Committee 不是又一个 Agent 框架，也不是聊天面板。

它要解决的是「多个智能主体如何像一个有制度的组织那样运作」：谁有权决定、决定怎么产生、授权给谁、执行了什么、结果由谁负责、历史能否追溯。

所以它必须同时具备四件事：

| 层 | 负责什么 | 由谁掌握 |
|---|---|---|
| **组织治理内核** | 根治理、委员会、成员、职务、授权、会议、决议、责任链、组织事件与档案 | Committee 自己（不可外包） |
| **授权与执行门禁** | Mandate、Delegation、默认拒绝策略、Tool Gateway、审批、执行审计 | Committee 自己 |
| **Runtime 接入** | Runtime Adapter 合同、Capability Manifest、Run 事实域、Gateway-only Proxy | Committee 自己（引擎可替换） |
| **治理内核** | 会议、出席、提案、表决、确定性计票、决议、纪要、决议溯源 | Committee 自己（不可外包） |
| **知识档案** | 六类知识空间、版本、内容寻址 Blob、访问控制、官方档案引用 | Committee 自己 |
| **本地控制台** | 本地 Web UI、JSON API、Session/CSRF、迁移 dry-run 展示 | Committee 自己 |
| **Agent Runtime** | 真正跑模型、调工具、维持会话、中断恢复 | 可替换的执行引擎，通过统一 Adapter 接入 |
| **工具执行** | 每一次真实动作的技术门禁、参数校验、审批、证据留存 | Committee 的 Tool Gateway |
| **知识档案** | 个人知识、职务记忆、委员会公共知识、正式档案、运行日志分域存放 | Committee，分域授权 |

一句话：**Runtime 负责「能做事」，组织内核负责「该不该做、谁批准、做完算谁的」。**

## 二、为什么建它

现有的多智能体项目（Paperclip、Trinity、MetaGPT、LangGraph、OpenHands 等）已经把「跑 Agent、接工具、做审批、记日志」做得很成熟，详见 [`docs/research/`](docs/research/)。

但它们共同的边界是：

- 组织形态是公司、部门、汇报树，不是多级委员会。
- 最高权力是 Board / Owner / Admin，不是一个独立于职务的根治理主体。
- 决策是「一个人点通过」，没有提案、法定人数、表决、决议和会议纪要。
- 授权是工具权限，不是「某委员会在某期限内授予某成员某项职权」。
- 责任链断裂：工具执行记录和「谁授权了这件事」通常不在同一处。

Committee 要补的正是这一层。它不重造 Runtime，而是把制度做成可执行、可审计、可恢复的数据结构。

## 三、和普通 Agent Host 的区别

| | 普通 Agent Host | Committee |
|---|---|---|
| 主体 | 一个用户 + 若干 Agent | 根治理主体 + 多级委员会 + 成员 |
| 权力来源 | 配置文件里的权限档位 | 组织制度 + 任命 + 授权（Mandate） |
| 决策 | 用户直接下指令 | 提案 → 会议 → 表决 → 决议 |
| 执行 | Agent 调工具 | 组织授权门禁 + 技术门禁，两道都过才执行 |
| 历史 | 会话记录、运行日志 | 组织事件（不可删改）+ 运行事件 + 正式档案 |
| 恢复 | 重跑或人工补 | 事件重放重建状态，崩溃后一致 |

## 四、当前阶段

```
研究阶段（已完成第一轮）
  └─ 前人工作与项目对比、组织模型、技术路线、TDR 草案
POC-01（已完成初版）
  └─ Org Store：持久化、事件追加、版本控制、幂等、并发、投影重建、完整性、备份恢复
POC-01.1（已完成，待审阅）
  └─ 存储契约加固：只追加保护、完整请求指纹、严格 JSON、单流契约、双版本、异步事务拒绝、真并发竞争
POC-02（已实现）
  └─ 最小组织实体：Principal / Committee / Membership / RoleDefinition / RoleAssignment
     含级联撤销、原子批量事件、v3 迁移、历史事件兼容、五类投影重建
POC-03（已实现）
  └─ Mandate / Delegation、可信 ActorContext、默认拒绝组织策略、
     独立技术门禁、Tool Gateway 双门禁、精确指纹审批、独立执行日志
POC-04（历史阶段，已退役）
  └─ Runtime Adapter 合同与 Registry、Runtime Policy Gate、独立 Run 事实域
     （事件/投影/Outbox/Artifact）、Run Proof、Fake Adapter
     （my-agent Worker 已被 POC-12.3 Committee Native Agent Engine 取代）
POC-05（已实现）
  └─ Meeting / Attendance / Proposal / Vote / Decision / Minutes、
     确定性计票、候选规则版本体系、Governance Policy Gate、
     Decision → Mandate 依据溯源
POC-06（已实现）
  └─ 本地 Web 控制台（8 视图 / 22 API）、六类知识域（独立 knowledge.db +
     内容寻址 Blob）、旧项目只读盘点与 dry-run 迁移规划
POC-07（已完成）
  └─ Query Facade（Server 零 __internal、Membership 不等于读取授权）、
     Sandbox 合同与双 Provider（Test/Docker）、信封加密与 Key Provider、
     Security Posture 自检
POC-08（已完成）
  └─ DPAPI 持久化 KEK、WebAuthn/Passkey 认证与 Root Enrollment 流程、
     13 项 Sandbox 隔离验证、跨 Store 统一备份 + HMAC、迁移审批绑定、
     治理规则生命周期与激活门禁、Security Center
POC-09（已完成）
  └─ 原子 Outbox、Dispatcher、Run Recovery、Docker Worker Adapter、
     Apply Restore（版本化目录切换）、跨 Store 完整性审计、
     多 Passkey 冗余、Operations Center、三 Job CI
POC-10（已实现，待验收）
POC-11（已实现，待验收）
POC-11.1（已实现，待验收）
  └─ 显式 sourceIds 授权、WorkPackage 跨 Store 对账 + 完整性审计、
     Graph partial 完整性、Profile 恶意输入防护、CI npm ci 修复
  └─ CLI 调度/缓存/合并、Knowledge Graph、Portable Profile、
     Knowledge WorkPackage（上下文清单 + Run/Artifact/提案链接）、
     多主体 sourceIds/projectIds 隔离、Windows AppContainer 预研 PoC（partially_verified）
  └─ Obsidian 官方 CLI Adapter（命令白名单 + 参数校验 + 输出解析）、
     多 Vault 来源注册表、项目注册表、Agent 知识工具（17 个）、
     修改提案 + Hash CAS、单实例数据目录锁、Knowledge Sources 控制台、11 维就绪度
```

完整路线见 [`docs/PROJECT-ROADMAP.md`](docs/PROJECT-ROADMAP.md)。

**必须说清的三件事：**

1. 现在没有任何真实组织。测试里的主体、委员会、成员关系全部是合成数据。
2. 研究报告里的 TDR 是**建议**，不是已批准决定。
3. 根治理、会议制度、委员任命都还没有实现，也没有被激活。

## 五、已有研究文档

| 文档 | 内容 |
|---|---|
| [`docs/research/20261221-committee-prior-art-and-project-comparison.md`](docs/research/20261221-committee-prior-art-and-project-comparison.md) | 主报告：前人工作、项目源码审查、许可证、四种技术路线与推荐架构 |
| [`docs/research/20261221-committee-project-comparison-matrix.md`](docs/research/20261221-committee-project-comparison-matrix.md) | 能力矩阵、成熟度评分、复用边界 |
| [`docs/research/20261221-committee-technical-decision-records.md`](docs/research/20261221-committee-technical-decision-records.md) | 20 条 TDR 草案（建议，待批准） |
| [`docs/poc/poc-01-org-store.md`](docs/poc/poc-01-org-store.md) | POC-01 / POC-01.1 实施记录、测试结果、已知限制 |
| [`docs/poc/poc-02-domain-model-design.md`](docs/poc/poc-02-domain-model-design.md) | POC-02 领域模型设计（设计原文，顶部附实施状态） |
| [`docs/poc/poc-02-domain-core.md`](docs/poc/poc-02-domain-core.md) | POC-02 实施报告：领域模型、不变量、事件、迁移、测试矩阵、已知限制 |
| [`docs/poc/poc-03-authority-and-tool-gateway.md`](docs/poc/poc-03-authority-and-tool-gateway.md) | POC-03 实施报告：Mandate/Delegation、双门禁、审批指纹、执行日志、威胁边界 |
| [`docs/security/poc-03-threat-model.md`](docs/security/poc-03-threat-model.md) | POC-03 威胁模型：保护什么、不保护什么、信任边界 |
| [`docs/poc/poc-04-runtime-adapter-and-my-agent.md`](docs/poc/poc-04-runtime-adapter-and-my-agent.md) | POC-04 实施报告：Runtime Adapter、Run 事实域、my-agent 受控接入 |
| [`docs/architecture/runtime-adapter-contract.md`](docs/architecture/runtime-adapter-contract.md) | Runtime Adapter 合同规范 |
| [`docs/security/poc-04-runtime-trust-boundary.md`](docs/security/poc-04-runtime-trust-boundary.md) | POC-04 信任边界（含 Worker 无 OS 沙箱的明确说明） |
| [`docs/poc/poc-05-governance-meetings-and-decisions.md`](docs/poc/poc-05-governance-meetings-and-decisions.md) | POC-05 实施报告：会议、提案、表决、决议、纪要、Decision→Mandate |
| [`docs/architecture/governance-domain.md`](docs/architecture/governance-domain.md) | Governance 领域架构（状态机、事件映射、不变量、原子性） |
| [`docs/security/poc-05-governance-trust-boundary.md`](docs/security/poc-05-governance-trust-boundary.md) | POC-05 信任边界（含计票依赖规则注册表未篡改的限制） |
| [`docs/poc/poc-06-local-console-knowledge-and-migration.md`](docs/poc/poc-06-local-console-knowledge-and-migration.md) | POC-06 实施报告：控制台、知识域、迁移盘点 |
| [`docs/architecture/local-control-panel.md`](docs/architecture/local-control-panel.md) | 本地控制台架构 |
| [`docs/architecture/knowledge-domain.md`](docs/architecture/knowledge-domain.md) | 知识档案域架构 |
| [`docs/architecture/legacy-migration.md`](docs/architecture/legacy-migration.md) | 旧项目迁移规划架构 |
| [`docs/security/poc-06-local-server-security.md`](docs/security/poc-06-local-server-security.md) | 本地 Server 安全边界 |
| [`docs/security/poc-06-knowledge-access-control.md`](docs/security/poc-06-knowledge-access-control.md) | 知识访问控制 |
| [`docs/poc/poc-07-security-hardening-and-production-foundation.md`](docs/poc/poc-07-security-hardening-and-production-foundation.md) | POC-07 实施报告 |
| [`docs/poc/poc-08-operational-security-and-controlled-runtime.md`](docs/poc/poc-08-operational-security-and-controlled-runtime.md) | POC-08 实施报告 |
| [`docs/poc/poc-09-containerized-runtime-and-recovery.md`](docs/poc/poc-09-containerized-runtime-and-recovery.md) | POC-09 实施报告 |
| [`docs/poc/poc-10-obsidian-cli-and-knowledge-management.md`](docs/poc/poc-10-obsidian-cli-and-knowledge-management.md) | POC-10 实施报告 |
| [`docs/poc/poc-11-knowledge-operations-and-native-sandbox.md`](docs/poc/poc-11-knowledge-operations-and-native-sandbox.md) | POC-11 实施报告 |
| [`docs/poc/poc-11-1-stability-security-acceptance.md`](docs/poc/poc-11-1-stability-security-acceptance.md) | POC-11.1 实施报告（Windows 判据见 POC-11.2） |
| [`docs/poc/poc-11-2-native-isolation-and-reconciliation-assurance.md`](docs/poc/poc-11-2-native-isolation-and-reconciliation-assurance.md) | POC-11.2 实施与验收报告 |
| [`docs/poc/poc-12-single-agent-controlled-execution.md`](docs/poc/poc-12-single-agent-controlled-execution.md) | POC-12 单 Agent 受控执行报告 |
| [`docs/poc/poc-12-1-agent-runtime-assurance.md`](docs/poc/poc-12-1-agent-runtime-assurance.md) | POC-12.1 运行时加固报告 |
| [`docs/poc/poc-12-2-runtime-truth-and-engine-closure.md`](docs/poc/poc-12-2-runtime-truth-and-engine-closure.md) | POC-12.2 运行时事实闭环报告 |
| [`docs/poc/poc-12-3-committee-native-agent-engine.md`](docs/poc/poc-12-3-committee-native-agent-engine.md) | POC-12.3 Committee Native Agent Engine 报告 |
| [`docs/poc/poc-12-4-agent-truth-and-recovery-closure.md`](docs/poc/poc-12-4-agent-truth-and-recovery-closure.md) | POC-12.4 Agent 执行事实与恢复闭环报告 |
| [`docs/poc/poc-12-5-single-agent-proof-and-recovery-closure.md`](docs/poc/poc-12-5-single-agent-proof-and-recovery-closure.md) | POC-12.5 单 Agent 持久恢复与成果证据闭环报告 |
| [`docs/poc/poc-12-6-session-authority-and-evidence-closure.md`](docs/poc/poc-12-6-session-authority-and-evidence-closure.md) | POC-12.6 Session 权限与 Evidence 一致性报告 |
| [`docs/poc/poc-12-7-session-content-and-evidence-integrity.md`](docs/poc/poc-12-7-session-content-and-evidence-integrity.md) | POC-12.7 Session 内容与运行证据完整性报告 |
| [`docs/poc/poc-12-8-evidence-source-reconciliation.md`](docs/poc/poc-12-8-evidence-source-reconciliation.md) | POC-12.8 多事实源对账与深层完整性报告 |
| [`docs/poc/poc-12-9-evidence-fail-closed-hardening.md`](docs/poc/poc-12-9-evidence-fail-closed-hardening.md) | POC-12.9 Evidence Fail-Closed 加固报告 |
| [`docs/poc/poc-13-organization-model.md`](docs/poc/poc-13-organization-model.md) | POC-13 Committee Organization Model 报告 |
| [`docs/operations/poc-12-1-acceptance-runbook.md`](docs/operations/poc-12-1-acceptance-runbook.md) | POC-12.1 验收手册 |
| [`docs/security/poc-12-1-security-audit.md`](docs/security/poc-12-1-security-audit.md) | POC-12.1 安全审计 |
| [`docs/operations/poc-12-acceptance-runbook.md`](docs/operations/poc-12-acceptance-runbook.md) | POC-12 验收手册 |
| [`docs/security/poc-12-security-audit.md`](docs/security/poc-12-security-audit.md) | POC-12 安全审计 |
| [`docs/operations/poc-11-2-acceptance-runbook.md`](docs/operations/poc-11-2-acceptance-runbook.md) | POC-11.2 验收手册 |
| [`docs/security/poc-11-2-security-audit.md`](docs/security/poc-11-2-security-audit.md) | POC-11.2 安全审计 |
| [`docs/operations/poc-11-1-acceptance-runbook.md`](docs/operations/poc-11-1-acceptance-runbook.md) | POC-11.1 验收手册 |
| [`docs/operations/poc-11-operations-runbook.md`](docs/operations/poc-11-operations-runbook.md) | POC-11 运维手册 |
| [`docs/operations/poc-10-operations-runbook.md`](docs/operations/poc-10-operations-runbook.md) | POC-10 运维手册 |
| [`docs/operations/poc-09-operations-runbook.md`](docs/operations/poc-09-operations-runbook.md) | 运维手册 |
| [`docs/adr/`](docs/adr/) | 技术决策记录（ADR-001 ~ ADR-160） |

## 六、当前正在做什么

POC-01 ~ POC-09 已完成；POC-10、POC-11 已实现，**等待你验收**。

已能做的事：注册主体、建立多级委员会（含环检测）、授予与撤销成员资格、定义与任命职务、级联撤销、签发与撤销 Mandate、建立受限委派、通过双门禁执行模拟工具、精确指纹审批、执行审计与重建、启动受控 Run、运行 Committee Native Agent Engine、召开会议、登记出席、提交与修订提案、开启表决、确定性计票、生成决议、起草与批准纪要、从决议签发带溯源的授权、**通过浏览器操作本地控制台（8 视图）、管理六类知识空间（含版本与内容寻址 Blob）、对旧项目做只读 dry-run 盘点**。

还不能做的事：没有真实 Root 身份与凭据、没有真实模型调用、没有真实工具（全部是模拟工具）、**Worker 没有 OS 级沙箱**、**正式治理制度未激活**、**知识库无静态加密**、**未执行任何真实数据导入**、无 TLS。

**重要边界**：
- `production_locked` 是默认模式，没有真实认证提供方时**所有写命令、工具调用与 Run 启动都会被拒绝**，且不注册任何 Runtime Adapter。
- `test_only` 模式只用于测试与演示，必须显式启用。
- **接入真实工具前必须先补 Worker 的 OS 级隔离**（详见 `docs/security/poc-04-runtime-trust-boundary.md`）。

代码结构：
- `src/persistence/` 存储层（SQLite 适配、事件、投影、迁移）
- `src/domain/` 组织领域（实体、不变量、Mandate/Delegation）
- `src/authorization/` 身份、策略、组织门禁、Bootstrap
- `src/gateway/` 工具注册表、技术门禁、审批、Tool Gateway
- `src/execution/` 独立执行日志
- `src/runtime/` Runtime Adapter、Run 事实域、Bridge、Artifact
- 测试在 `tests/{persistence,domain,authorization,gateway,runtime}/`

## 七、运行与测试

要求：Node.js ≥ 26（开发与验证使用 `v26.13.1`），Windows 本地可运行，零第三方运行时依赖。

```bash
# 全部测试
npm test

# 只跑存储测试（77 项）
npm run test:persistence

# 只跑领域测试（110 项）
npm run test:domain

# 只跑授权测试（74 项）
npm run test:authorization

# 只跑网关测试（51 项）
npm run test:gateway

# 只跑 Runtime 测试（75 项）
npm run test:runtime

# Runtime Adapter 与 Bridge（31 + 6 项）
npm run test:runtime-adapters
npm run test:runtime-bridge

# 只跑治理测试（73 项）
npm run test:governance

# 只跑知识测试（29 项）
npm run test:knowledge

# 只跑迁移测试（24 项）
npm run test:migration

# 只跑 Server 测试（24 项）
npm run test:server

# 只跑 UI 测试（17 项）
npm run test:ui

# 只跑安全边界测试（40 项）
npm run test:security

# 只跑 Sandbox 测试（25 项）
npm run test:sandbox

# 只跑加密测试（38 项）
npm run test:crypto

# 只跑认证测试（33 项，真实 WebAuthn 验证）
npm run test:auth

# 只跑备份测试（24 项）
npm run test:backup

# 只跑平台测试（16 项，含 5 项真实 Windows DPAPI）
npm run test:platform

# 只跑 Docker 集成测试（15 项；本机无 Docker 时全部 skip）
npm run test:docker

# 只跑 Outbox / Dispatcher / Recovery 测试（30 项）
npm run test:outbox

# 只跑 Docker Worker Adapter 测试（36 项，含 2 项 Docker skip）
npm run test:docker-worker

# POC-01 演示：存储层写入→重建→备份→恢复
npm run poc01

# POC-02 演示：组织领域内核 21 步（含级联撤销、环拒绝、迁移兼容）
npm run poc02

# POC-03 演示：授权与双门禁 21 步（含生产锁定对照、扩权拒绝、审批、重放）
npm run poc03

# POC-04 演示：Runtime 与 Run 事实域 18 步（Fake Adapter，无真实模型）
npm run poc04

# POC-05 演示：治理内核 14 组 36 步（候选规则，非正式制度）
npm run poc05

# POC-06 演示：控制台 + 知识 + 迁移 12 组 36 步
npm run poc06

# 启动本地 Demo 控制台（临时数据，Ctrl+C 清理）
npm run ui:demo

# 启动 Locked Shell（生产锁定，无 Demo 身份）
npm run ui:locked

# POC-07 演示：安全加固 8 组
npm run poc07

# 安全状态检查（如实报告阻塞项）
npm run security:status

# Root 状态（NOT ENROLLED）
npm run root:status

# POC-08 演示：安全闭环 12 组
npm run poc08

# 动态安全状态（真实探测）
npm run security:posture

# Docker 隔离验证（无 Docker 时报告未执行）
npm run docker:verify

# 统一备份 / 校验 / 恢复 staging
npm run backup:create -- --home <dir>
npm run backup:verify -- --home <dir> --backup <dir>
npm run restore:staging -- --home <dir> --backup <dir> --staging <dir>

# Root Enrollment（**不会自动注册**）
npm run root:enroll -- status
npm run root:enroll -- begin --origin http://localhost:7801

# POC-09 演示：容器化 Runtime 与恢复 11 组
npm run poc09

# 运维状态汇总
npm run ops:status -- --home <数据目录>

# Run Recovery 扫描（只读；--apply 才执行安全动作）
npm run recovery:scan -- --home <数据目录>

# POC-10：Obsidian CLI 状态与能力（只读，不写 Vault）
npm run obsidian:status
npm run obsidian:vaults
npm run obsidian:capabilities

# POC-10：知识来源与查询（需本机配置，见运维手册）
npm run knowledge:sources
npm run knowledge:search -- --source <sourceId> --query "关键词"

# POC-10：单实例数据目录锁
npm run instance:status  -- --home <数据目录>
npm run instance:inspect -- --home <数据目录>
npm run instance:recover -- --home <数据目录> --confirm-instance-id <ID>

# POC-10 演示：Obsidian CLI 集成与知识管理 19 组
npm run poc10
```

测试全部使用系统临时目录，不读取、不写入任何真实项目数据。

## 八、接下来的实施阶段

| 阶段 | 目标 | 状态 |
|---|---|---|
| 研究阶段 | 总体架构、组织模型、前人工作 | 已完成第一轮 |
| POC-01 | Org Store、事务、事件、投影、恢复 | 已完成初版 |
| POC-01.1 | 存储契约加固 | 已完成 |
| POC-02 | 最小组织实体（委员会、成员、职务） | 已实现 |
| POC-03 | 授权与 Tool Gateway 双门禁 | 已实现 |
| POC-04 | Runtime Adapter 与 my-agent 受控接入（历史，已退役） | 历史 |
| POC-05 | Meeting / Proposal / Vote / Decision / Minutes | 已实现 |
| POC-06 | 本地控制台、知识档案、旧项目 dry-run 迁移 | 已实现 |
| POC-07 | 安全边界加固、Sandbox、加密、Posture | 已完成 |
| POC-08 | 持久化密钥、Passkey、统一备份、审批门禁、Security Center | 已完成 |
| POC-09 | 原子 Outbox、Docker Worker、Apply Restore、完整性审计、Operations | 已完成 |
| POC-10 | Obsidian 官方 CLI、多 Vault 知识来源、Agent 知识工具、单实例锁 | 已实现，待验收 |
| POC-11 | CLI 调度、图谱、Profile、WorkPackage、多主体隔离、Windows 预研 | 已实现，待验收 |
| POC-11.1 | 显式来源授权、跨 Store 对账、partial 图谱、Profile 加固、CI 修复 | 已实现，待验收 |
| POC-11.2 | Windows 启动器加固（句柄/环境/命令行/ACL/证据链）、对账 Fail-Closed、Mandate 并集、元数据过滤 | 已实现，待验收 |
| POC-12 | Windows AppContainer Runtime 接入、Host Model Broker、Bridge model 协议、Tool Gateway 闭环、Artifact/Review、取消/未知语义 | 已实现，待验收 |
| POC-12.1 | RunExecutionControl、真实取消/超时清理、可信启动证明/HMAC 证据、Usage Ledger、Provider SSRF、Tool 可信参数、WorkPackage Criteria/Saga、Engine Bundle | 已实现，待验收 |
| POC-12.2 | Parent 取消状态机、两阶段终止与 Artifact 收集、Model 请求幂等、Bridge fail-closed、Criteria 真实验证、Evidence 验证级别拆分 | 已实现，待验收 |
| POC-12.3 | Committee Native Agent Engine、Runtime Supervisor 持久化、旧 my-agent 退役、Worker Token/Job 独立验证、Independent Review | 已实现，待验收 |
| POC-12.4 | Parent-owned Agent Context、Model/Tool Invocation 事实、Checkpoint 恢复、原子 Admission/Dispatch Claim、WorkPackage Evidence Snapshot、Engine Bundle 白名单 | 已实现，待验收 |
| POC-12.5 | Context 身份绑定与 fail-closed、Request ID 事务内冲突、Outbox Dispatch 不变量、Checkpoint v3 Action 持久化与跨进程恢复、异步 Evidence Finalization | 已实现，待验收 |
| POC-12.6 | Session 访问控制、Parent-Owned Restore、Deadline/Budget 连续性、Action Snapshot 绑定、Evidence 事务一致性与 Readiness 证明来源 | 已实现，待验收 |
| POC-12.7 | Session 内容独立授权、范围 Integrity、Run Deadline 持久化、Model Turn 证据不可变性与 Evidence 完整性/稳定 Hash | 已实现，待验收 |
| POC-12.8 | Model/Usage Ledger/Session 逐请求对账、Tool Result Hash/Ref 绑定、Session Integrity 深层校验与 Deadline 诊断 | 已实现，待验收 |
| POC-12.9 | 三事实源 fail-closed、请求级 Usage、按 Request ID 绑定 Provider、多 Run 聚合与 Integrity 必需引用 | 已实现，待验收 |
| POC-13 | 委员会组织模型实体化：Agenda/AgendaItem/Resolution、Role 语义键与 Chair≠Authority、议程冻结绑定、Resolution→Mandate、Minutes/WorkPackage 组织关联、Overview 与完整性审计 | 已实现，待验收 |

每一阶段开始前都需要你确认，不自动推进。

## 九、边界

明确不做（本轮及近期）：

- 不实现真实 Root 身份与根凭据。`user-root` 目前只是领域类型与合成测试数据。
- 不初始化真实中央委员会，不任命真实委员。
- 不接真实工具：`demo.read` / `demo.write` / `demo.process` 全部是模拟实现，不碰文件、进程、网络。
- 不激活正式会议与表决制度：候选规则仅供 `test_only`，正式法定人数/通过门槛需用户批准。
- 不执行真实数据导入：旧项目只做 metadata-only 只读盘点与 dry-run 计划。
- 不提供 SQLite 全库加密：Blob 已加密，但数据库本身与元数据仍是明文，不能当密码仓库。
- 不注册真实 Root：`ROOT NOT ENROLLED`，需你亲自执行 `npm run root:enroll`。
- 不激活正式治理规则：`NO FORMAL GOVERNANCE RULE ACTIVATED`。
- 生产 Runtime 在无 OS 级隔离时 fail-closed（本机无 Docker）。
- 不执行真实数据导入：`PRODUCTION IMPORT LOCKED`。
- 不自动安装 Docker、不自动拉取镜像、不修改系统安全配置。
- Worker 容器化代码已实现，但本机无 Docker Engine，**未真实验证**。
- 不提供万能 Root 重置入口：用多 Passkey 冗余恢复。
- Obsidian Vault 只经官方 CLI 操作；不直接读写 Vault 文件，不修改 `.obsidian`。
- 不提供删除/移动/重命名/历史恢复/插件/主题/`eval`/任意 `command id`。
- 已有笔记修改必须提案 + 审批 + Hash CAS；Agent 只能在白名单目录创建/追加。
- 真实 Vault 写入未验证（`live_write_not_verified`；`obsidian:live-smoke` 需双确认、默认不运行）。
- Windows 原生隔离 `partially_verified`，未达 verified 前不开放真实执行。
- 不提供一键 Apply Restore：必须人工逐参数确认。
- 不接模型、不接 MCP、不接 Agent Runtime。
- 不做前端管理面板。
- 不迁移旧项目目录（central / my-agent）中的任何真实数据。
- 不引入 Paperclip、Trinity、LangGraph、Temporal、Restate、OPA、Cedar 等作为运行依赖。

## 十、许可证

尚未确定。在正式对外复用前需要明确许可证，这是待你决定的事项之一。

> **POC-12.5 审计补充**：POC-12.4 遗留的 Context Resolver 身份/依赖 fail-closed、Request ID 事务内 Fingerprint 冲突、Outbox Dispatch 不变量、Action 持久化与跨进程恢复、WorkPackage 来源实时重验证已在 POC-12.5 修复；本报告描述的是 POC-12.4 时点状态。

# POC-12.4：Agent 执行事实、上下文权威性与可靠恢复闭环

> 状态：实施完成，待用户验收（部分 P0 以明确限制记录）
> 基线：`b79fe5b7df54fe9eb2d36d80f4ccdccbe5469b50`（POC-12.3）
> 分支：`feat/poc-12-4-agent-truth-and-recovery-closure`

## 一、结论

本阶段完成了 POC-12.3 的主要可信边界修复：

- **Parent-owned Agent Context Resolver**：`src/runtime/context/agent-context-resolver.mjs`，调用者 `metadata.agentContext` 不再可信；
- **来源重新读取与 Hash 校验**：WorkPackage Manifest 来源通过 Knowledge Source Service 重新读取，Hash 不一致拒绝；
- **Parent Tool Invocation ID**：`invocationId = f(runId, toolCallId)`，Tool Result 携带真实 Invocation ID；
- **Model Request ID**：Agent Turn → Bridge → Model Broker → Checkpoint 统一 `mreq-<runId>-<turn>`；
- **去除 Worker 自报授权**：不再产生 `AgentToolCallAuthorized`；
- **Checkpoint Schema v2**：真实 Conversation Snapshot、Tool/Model 状态、Context/Engine Hash；
- **数据库级 Append-only**：Event/Checkpoint 触发器；
- **原子 Admission**：RunRequested + Outbox 同事务，活跃 Run 上限在事务内检查；
- **Dispatch Claim**：Outbox 条件 Claim，重复 dispatch 不启动第二个 Worker；
- **WorkPackage Evidence Snapshot**：Artifact 实际 Hash、Tool Journal、Run/Manifest/Criteria 快照；
- **Engine Bundle Installer 白名单**：只复制 `ENGINE_FILES` 的 Agent Engine 文件并逐文件 Hash 校验；
- **旧 Runtime 静态审计**：`npm run audit:legacy` 扫描活跃路径。

**验收口径：`accepted_with_known_limitations`。** 单 Agent 执行事实链已建立；生产就绪仍为 `not_ready`。

## 二、Parent Context Authority

实现：`src/runtime/context/agent-context-resolver.mjs`

- Principal / Membership / Committee：来自 Run 投影与 Organization Snapshot；
- Mandate / Policy：来自 Organization Policy Gate；
- Allowed Sources：来自 WorkPackage Context Manifest，必须属于 WorkPackage Source Scope；
- Source 正文：通过 Knowledge Source Service 重新读取，当前 Hash 与 Manifest Hash 比较；不匹配 `RUNTIME_CONTEXT_SOURCE_CHANGED`；
- Allowed Tools：Parent Tool Catalog + Organization Policy；
- Engine Build Hash：`computeEngineBundle()`；
- 外部 `metadata.agentContext` 完全忽略。

测试：`tests/runtime/agent-context-resolver.test.mjs`、`tests/runtime/agent-context-authority.test.mjs`、`tests/knowledge/work-package.test.mjs`。

## 三、Model / Tool Invocation Facts

- Tool Call ID 由 Agent Engine 生成；
- Parent Runtime Proxy 生成稳定 `invocationId`；
- Tool Gateway 的 Journal 记录真实调用；
- Bridge 返回 `invocationId`、`outcome`、`outcomeUnknown`；
- Agent Event Journal 记录 `invocationId`，不记录 Worker 自报授权；
- Tool UNKNOWN/模型超时经 Adapter `outcomeUnknown` 传播到 Run `outcome_unknown`；
- 重复 tool call 使用相同 invocationId 时 Gateway 返回既有结果，不重复副作用。

测试：`tests/agent-engine/integration.test.mjs` INT1/INT3、`tests/runtime/controlled-worker-adapter.test.mjs`。

## 四、Session / Checkpoint

Schema v2 增加：
- Conversation Snapshot（上限 256KB）；
- Context Manifest ID/Hash、Context Snapshot Hash；
- completedToolCallIds、toolInvocationRefs、toolResults；
- settled/unsettled Model Request IDs、pending Tool Invocation IDs；
- Engine Build Hash。

事务：
- Event 使用 `BEGIN IMMEDIATE` 分配 sequence；
- Checkpoint 与 Session `lastCheckpointId` 同事务；
- Event/Checkpoint UPDATE/DELETE 由数据库触发器拒绝。

恢复 API：
- `agentSessions.restore()` → `CheckpointManager.restoreSession()`；
- 返回 `resumeFrom.conversation`、已完成 Tool IDs、已结算 Model IDs；
- `AgentEngine.run({ resumeFrom })` 可从真实 Checkpoint 继续，已完成的 Tool Call 不重复执行（AL6）；
- 缺失 Conversation Snapshot、Deadline 过期、Engine Hash/Manifest/Hash 不匹配 → Quarantine。

测试：`tests/agent-engine/session-store.test.mjs` SS1–SS3、`checkpoint-recovery.test.mjs` CP1–CP5、`agent-loop.test.mjs` AL6。

## 五、Runtime Admission / Dispatch

- `run_projection.request_id` 唯一索引；
- `appendEventsWithOutbox` 在同一 `BEGIN IMMEDIATE` 事务中执行 Admission 检查、RunRequested、Outbox；
- Outbox `claimOutbox` 条件更新，重复 dispatch 返回既有状态；
- DispatchStarted 的 Run 不自动重派发；
- `waitForRun` 超时抛 `RUNTIME_WAIT_TIMEOUT`，不返回伪 completed。

测试：`tests/runtime/run-store.test.mjs` RS-ADM1、`runtime-supervisor-persistence.test.mjs` SP1–SP4。

## 六、WorkPackage Evidence / Review

- Artifact 从 Artifact Store 重新读取并计算 SHA-256/大小；
- Tool Journal 记录 Invocation ID、Tool ID、Outcome、Authorization Ref；
- Run 记录 Principal/Committee/Engine Build/终态；
- Context Manifest/Source Hash 进入 Evidence Snapshot；
- Review Record 保存 `snapshot_json`；
- `complete()` 重新计算 Evidence Snapshot，Artifact/Tool/Run/Manifest 变化使旧 Review stale；
- Review Record 与 WorkReview Event 在同一 Work Store 事务写入。

`workPackages.verifySources()` 提供真实来源 Hash 重新验证 API；`WorkSourceVerified` 事件进入 Evidence Snapshot。

测试：`tests/knowledge/work-review.test.mjs` RV1–RV6、`tests/knowledge/work-package.test.mjs` WP11（含 `verifySources`）。

## 七、Engine Bundle

- `ENGINE_FILES` 唯一清单；
- `installAgentEngine` 只复制 `src/agent-engine/` 白名单文件；
- 逐文件 Hash 校验；
- 安装目录出现清单外文件立即拒绝；
- `vm.SourceTextModule` 仅作隔离环境源码加载，不是 OS 安全边界。

测试：`tests/runtime/engine-bundle.test.mjs` EB1–EB4。

## 八、旧 Runtime 静态审计

`scripts/audit-legacy-runtime.mjs` 扫描 `src/`、`scripts/`、`tests/`、`.github/`、`package.json`、`README.md`，禁止 `COMMITTEE_MY_AGENT_ROOT`、`myAgentRoot`、`adapters/my-agent`、`poc04:my-agent` 等活跃依赖。
白名单仅为：
- `src/migration/my-agent-asset-mapper.mjs`（纯数据迁移）
- `src/runtime/bridge/worker.mjs`（POC-09 Docker 历史模块，非默认 Runtime）
- `src/runtime/adapters/docker-worker/build-context.mjs`（Docker 历史构建模块）
- 审计脚本自身

CI 执行 `npm run audit:legacy`。

## 九、演示

`npm run poc12:4`（`scripts/poc-12-4-demo.mjs`）实际输出：
- `contextManifestHash`；
- `sourceVerification=true`；
- 4 个 `mreq-*` Model Request ID；
- 3 个 `inv-*` Tool Invocation ID；
- `checkpointRestorePlan`（完成态 Checkpoint 明确 quarantine）；
- Session Journal integrity=true；
- WorkPackage completed + Independent Review approved。

## 十、测试

| 套件 | 结果 |
|---|---|
| Non-Docker 本机 | 1354 tests / 1354 pass / 0 fail / 0 skip（Windows 上真实 AppContainer 集成已包含在套件内） |
| Windows sandbox | 12/12 PASS |
| Windows AppContainer Integration | 4/4 PASS |
| WorkPackage → Run → Review | 2/2 PASS |
| Agent Context Resolver | 7/7 PASS |
| Agent Context Authority | 1/1 PASS |
| Tool Gateway（含 UNKNOWN 不重试） | 18/18 PASS |
| Native Engine / Session / Checkpoint / Tool | 全部 PASS |

## 十一、已知限制（不得当作生产就绪）

- 真实模型商业 API **未调用**；Fake Provider 通过不等于真实模型可用；
- 真实 Vault 写入 `live_write_not_verified`；
- Root Enrollment、正式治理激活、Production Import 仍锁定；
- SQLite 仍明文；Checkpoint Conversation Snapshot 的敏感数据保护只在 TEST_ONLY 合成数据条件下验证；
- WorkPackage `source_hash_match` 的完整内容重验证通过 `workPackages.verifySources()` 显式 API 完成；自动在 `complete()` 中重新拉取来源仍受现有同步 WorkService 接口限制，需在后续版本改为异步证据流水线；
- Windows Token/Job 只在本机 Windows 10 + MinGW 验证，跨机器/跨用户未测；
- Docker 历史失败保留（DNS、宿主敏感路径、rootfs UNKNOWN、DW9/DW10）。

## 十二、POC-13 准入

**测试环境设计级准入：具备。**
**正式多 Agent 并行执行：不具备。** 需先解决真实模型/真实 Vault/生产权限与跨机器验证，并将 WorkService 来源证据完全异步化。

## 十三、Git

- 分支：`feat/poc-12-4-agent-truth-and-recovery-closure`
- 代码完成提交：
  - `c52b516` feat(agent-engine): checkpoint v2 snapshots, request IDs and resume replay
  - `269628d` feat(runtime): parent-owned context, atomic admission and invocation evidence
  - `6c68234` test(poc-12.4): cover context authority, checkpoint recovery, admission and UNKNOWN
  - `9067721` docs(poc-12.4): report, architecture, security, runbook, ADR-125..130 and CI
- 代码完成 HEAD：`90677218ac26849b388895c053148284bc42eb24`（后续仅文档回填提交，不改变代码）

## 十四、CI（代码完成提交 `9067721`）

POC-12.2 非 Docker Workflow：https://github.com/ChangGuanDaoRen/committee/actions/runs/51774951585

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51774951585/job/160060846265 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51774951585/job/160060846367 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51774951585/job/160060846035 |

Windows 实际执行：Non-docker tests（含真实 AppContainer Integration、WorkPackage → Run → Review）→ DPAPI → MinGW → 12 项 native sandbox → runtime/engine status → `audit:legacy` → 全部 demos（含 `poc12:3`/`poc12:4`）→ `git diff --check`。

POC-09 CI：https://github.com/ChangGuanDaoRen/committee/actions/runs/51774951607

| Job | 结果 | 说明 |
|---|---|---|
| Windows platform (DPAPI) | success | — |
| Linux unit + integration | failure | 既有 Docker 相关失败保留 |
| Linux Docker (real containers) | failure | 既有真实失败保留：DNS 未隔离、`/proc/1/root/etc/shadow` 可见等 |

Docker 失败未修绿、未跳过、未放宽断言。

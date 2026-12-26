# POC-12.9：Evidence Fail-Closed Hardening

> 基线：`24567853ac0778193b741e21e5633b87bbec28bb`（POC-12.8）
> 分支：`feat/poc-12-9-evidence-fail-closed-hardening`
> 状态：实施完成，待独立审查与验收

## 一、结论

POC-12.9 修复 POC-12.8 审查确认的残余缺口：**任何必需事实源缺失、不可读、不完整或无法相互印证，都不得被记录为 `consistent` / `available` 或通过 Review / Complete**。

POC-12 单 Agent 运行基础具备进入 POC-13 组织模型建设的条件；正式多 Agent 并行执行仍不开放。`production_readiness = not_ready`。

## 二、事实源、字段来源与对账规则

| 事实源 | 权威字段 | 归属 | 冲突/不可用处理 |
|---|---|---|---|
| Usage Ledger v2（`usage-ledger.mjs` / `usage-ledger-store.mjs`） | `reservations`、`dispatchStarted`、`settled`、`unknownRequests`、`attempts`、`settlements[]`（requestId/outcome/usage/usageSource/providerId/at）、`requestProviders`、`settlementsAvailable` | Model Broker 持久层 | 不可读→`unavailable`；请求级 Usage 与 Model Turn 不一致、累计与请求级之和不一致→`conflict`；v1 历史无请求级明细→`HISTORICAL_USAGE_UNAVAILABLE` fail-closed |
| Agent Session Store `agent_model_turn` | `requestId`、`sessionId`、`runId`、`turn`、`provider_id`、`state`、`usage`、`responseRef/Hash`、`actionSnapshotId/Hash`、`engineBuildHash` | Parent 记录 | 不可读→`unavailable`；与 Ledger/Event 任一来源不一致→`conflict` |
| Agent Event | `AgentModelRequestDispatched` | Session 事件流 | **必需事实源**；不可读→`unavailable`；Event 单边 Request ID→`EVENT_WITHOUT_LEDGER_OR_MODEL_TURN`；重复/非法→`EVENT_DUPLICATE_REQUEST_ID` / `EVENT_INVALID_REQUEST_ID` |
| Tool Journal | `invocationId`、`toolId`、`status`、`permitId`、`permitConsumed`、`approvalId`、`requestFingerprint`、`startedAt/finishedAt`、`result_json` → `resultHash/resultRef/resultState` | Tool 执行日志 | 显式 `truncated:true`/`complete:false`/读取失败/`resultState='corrupt'`→`unavailable`；succeeded 无有效 Result Hash→拒绝 Review；原始正文不进入 Evidence |
| Work Store | Evidence Snapshot + Snapshot Hash + Finalization Event | 单事务提交 | 篡改 Snapshot→Hash 校验失败；任何关键事实变化→Review Stale |

## 三、POC-12.8 遗留缺口关闭清单

| POC-12.8 缺口 | 是否关闭 | 代码依据 | 测试依据 |
|---|---|---|---|
| Event 读取失败未进入 `reconcileFailure` | 是 | `src/knowledge/work/evidence-reconciliation.mjs`：`unavailableSources` 包含 `events`，任一必需来源不可用即 `unavailable` | MSR8 |
| Event 单边 Request ID 可作为一致记录 | 是 | `EVENT_WITHOUT_LEDGER_OR_MODEL_TURN` / `EVENT_DUPLICATE_REQUEST_ID` / `EVENT_INVALID_REQUEST_ID` | MSR8 |
| 多请求 Usage 仅单请求比较 Run 级累计 | 是 | `usage-ledger.mjs` v2 `settlements[]`；`model-broker.mjs` 请求级结算；Collector 逐 Request ID 与累计双重对账 | MSR9、MSR10 |
| 全局 `modelProvidersOption[0].providerId` 推断所有请求 | 是 | `src/index.mjs` `onRequestProvider` / `providerForRequest(runId, requestId)`；`agent_model_turn.provider_id`；`providerVerified` | MSR1、MSR5、MSR11 |
| 多 Run 状态后一个 `no_requests` 覆盖前一个 `available` | 是 | `work-service.mjs` 单调状态聚合 `MODEL_STATUS_RANK` 与 `modelReconciliations[]` | MSR12 |
| Session Integrity null/空值绕过与畸形 JSON 抛异常 | 是 | `agent-session-store.mjs` `checkDetailedRelationships`；`checkpoint-manager.mjs`；公开 `problems`/`reasons` | SID7–SID12、SIF1、CP13 |
| Tool 显式截断与 1000+ 完整读取真实测试不足 | 是 | `tool-evidence-hardening.test.mjs` TE1–TE6；`tool-journal.mjs` `resultState='corrupt'` | TE1–TE6 |
| 非终态 Run 跨实例重启 Deadline 回归 | 是 | `deadline-authorization-reconciliation.test.mjs` DAR5–DAR8 | DAR5–DAR8 |

## 四、Hash 覆盖与 Review / Complete

Evidence Digest 使用 Canonical JSON 与确定性排序，覆盖：
- 全部 Run 的独立对账结果 `modelReconciliations[]` 与全部 Request ID 记录 `modelRequests[]`；
- 请求级 `ledgerUsage`、`ledgerUsageSource`、`parentProviderId`、`ledgerProviderId`、`providerVerified`、`flags`、`consistent`；
- Tool `authorizationDecisionRef`、`approvalId`、`permitId`、`permitConsumed`、`requestFingerprint`、`resultRef/Hash/State`、`startedAt/finishedAt`；
- Source、Artifact、Run 身份/终态、Criteria 非人工评估。

排除易变 `finalizedAt`、随机 Verification ID、原始 Tool Result 正文、Prompt、凭据；Manual Review 保持独立。
`Evidence Snapshot + Snapshot Hash + Finalization Event` 仍为 Work Store 单事务；不声称跨 Store 单一 ACID 事务。Complete 前重新 Finalize，冲突/不可用/截断均 fail-closed。

## 五、版本兼容与历史数据

- **Usage Ledger v1 → v2**：`createFileLedgerStore` 兼容读取 v1/v2；`createUsageLedger.restore()` 对 v1 保留预算/累计状态但设置 `settlementsAvailable=false`，不反向虚构请求级明细；Evidence 返回 `HISTORICAL_USAGE_UNAVAILABLE` 并拒绝 Review（MSR10）。
- **Agent Session Store v3 → v4**：`provider_id` 列显式迁移补列，历史 Model Turn 保持 `providerId=null`，不伪造（SSM1）。
- Run Projection v5、Tool Journal Projection Rebuild、Checkpoint Schema 3/4 均保留原有兼容测试与迁移测试。

## 六、测试与 CI

### 本机读数

- `npm run test:non-docker`：**1501 tests / 1495 pass / 0 fail / 6 skip**
- 专项故障注入（MSR8–MSR12、TE1–TE6、SID7–SID12、SIF1、DAR5–DAR8、SSM1、CP13）：**40/40 pass**
- Windows sandbox：12/12 PASS（readiness=verified）
- Windows AppContainer Integration：4/4 PASS；WorkPackage→Run→Review：2/2 PASS
- 全部 Demo（poc10–poc12:9）：14/14 exit 0
- `npm run audit:legacy`：ok=true, findings=[]

### Git 与 CI

- 分支：`feat/poc-12-9-evidence-fail-closed-hardening`
- 基线：`24567853ac0778193b741e21e5633b87bbec28bb`
- 提交：
  - `3bd5213` feat(poc-12.9): evidence fail-closed hardening across model, tool and session sources
  - `16b4a00` test(poc-12.9): add MSR/TE/SID/SIF/DAR/SSM/CP fault injection tests
  - `e3894ce` docs(poc-12.9): report, architecture, security, runbook, ADR-155..157, demo and CI
- 代码完成 HEAD：`e3894ce`（后续仅文档回填提交，不改变代码）

POC-12.2 非 Docker Workflow（`e3894ce`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51910545636

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51910545636/job/160494575219 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51910545636/job/160494574921 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51910545636/job/160494575403 |

POC-09 CI（Docker，`e3894ce`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51910545635
- Windows platform (DPAPI)：**success**
- Linux unit + integration：**failure**（既有 Docker 相关单测失败保留）
- Linux Docker (real containers)：**failure**（真实隔离失败保留：DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN；DW9/DW10 错误映射未修改）
- 未修绿、未跳过、未放宽断言。

## 七、已完成但仅 Fake Provider 验证 / 历史不可验证 / 仍未验证 / 已知失败

- **已完成并有测试证明**：三事实源 fail-closed、Event 单边/重复、请求级 Usage、Provider 按 Request ID 绑定、多 Run 聚合、Session Integrity 必需引用与畸形 JSON、Tool 截断与 Result Hash、非终态 Deadline、v1/v3 历史兼容。
- **已完成但仅 Fake Provider 验证**：真实 Broker/Provider 选择链通过 Fake Provider + 受控 Registry 验证；Provider 身份来源不依赖响应正文。真实商业模型 API 未调用。
- **历史数据不可验证**：v1 Usage Ledger 无请求级 Usage；v3 Agent Session Store 无 `provider_id`；两者保持 fail-closed，不伪造历史明细。
- **仍未验证**：真实 Obsidian Vault 写入、Root Enrollment、正式 Governance Activation、Production Import、SQLite 敏感数据加密、跨机器/跨用户 Windows Token/Job 安全边界、Runtime Supervisor Resume 与 Controlled Worker Adapter 正式恢复（仍 `resume:false`）。
- **已知失败**：GitHub Docker CI 既有真实失败保留（DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN、DW9/DW10 错误映射），未修绿、未跳过、未放宽断言。`production_readiness = not_ready`。

## 八、POC-13 准入

POC-12.9 关闭 Evidence Fail-Closed 残余缺口；建议独立审查通过后进入 **POC-13 组织模型建设**（Agent Principal / Membership / Role Assignment / Chair-Member / Meeting / Agenda / Minutes / Resolution / Mandate / WorkPackage / Independent Review）。当前阶段不提前开启正式多 Agent 并行执行。

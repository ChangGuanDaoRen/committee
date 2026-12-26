# POC-12.8：Evidence 多事实源对账与 Session Integrity 深层校验

> 基线：`726de2220890425b0f1af0b84dc22d2b32f4bfb2`（POC-12.7）
> 分支：`feat/poc-12-8-evidence-source-reconciliation`
> 状态：实施完成，待用户验收（`accepted_with_known_limitations`）

## 一、结论

POC-12.8 建立真正可核验的多事实源对账机制，关闭 POC-12.7 审查确认的 Evidence 证据链缺口：

1. Model Evidence 逐 Request ID 对账 Usage Ledger / Agent Session Store / Agent Event；
2. Tool Evidence 从真实持久化 `result_json` 计算 Result Hash / Ref 并完整进入稳定 Evidence Digest；
3. Session Integrity 从存在性检查升级为范围关系、内容 Hash、Action Snapshot 与 Event Sequence 深层校验；
4. Deadline / Authorization 对 `Number(null)===0` 做显式防护，并如实记录当前授权模型没有 Run 级 Deadline 语义。

POC-12.8 验收建议：**通过（带已知限制）**，具备进入 POC-13 组织模型建设条件。`production_readiness = not_ready`。

## 二、事实源、字段来源与对账规则

| 事实源 | 权威字段 | 归属 | 冲突处理 |
|---|---|---|---|
| Usage Ledger / FileLedgerStore | `reservations`、`dispatchStarted`、`settled`、`unknownRequests`、`attempts`、`usage` | Model Broker 持久层 | 不可读→`unavailable`；单侧缺失/状态不一致/Usage 不一致→`conflict` |
| Agent Session Store `agent_model_turn` | `requestId`、`sessionId`、`runId`、`turn`、`provider_id`、`state`、`usage`、`responseRef/Hash`、`actionSnapshotId/Hash`、`engineBuildHash` | Parent 记录 | 不可读→`unavailable`；与 Ledger 不一致→`conflict` |
| Agent Event | `AgentModelRequestDispatched` | Session 事件流 | 派发事件佐证；事件不可用不伪造事实 |
| Tool Journal | `invocationId`、`toolId`、`status`、`permitId`、`permitConsumed`、`requestFingerprint`、`startedAt/finishedAt`、`result_json` → `resultHash/resultRef/resultState` | Tool 执行日志 | 读取失败→`unavailable`；显式截断→`truncated`；结果缺失/Hash 不可验证→拒绝 Review |
| Work Store | Evidence Snapshot + Snapshot Hash + Finalization Event | 单事务提交 | 篡改 Snapshot→Hash 校验失败；任何关键事实变化→Review Stale |

## 三、P1 缺陷关闭清单

| P1 问题 | 关闭 | 代码依据 | 测试依据 |
|---|---|---|---|
| 仅查询 Model Turn 不等同于 Ledger 一致 | 是 | `src/knowledge/work/evidence-reconciliation.mjs`；`src/knowledge/work/work-service.mjs`；`src/index.mjs` | MSR1–MSR6；EV10–EV12 |
| Provider 身份未持久化/可被响应自报 | 是 | `agent-session-store.mjs` schema v4 `provider_id`；`src/index.mjs` Parent 选取；`work-service.mjs` `providerVerified` | MSR1、MSR5 |
| Tool Result Hash/Ref 为空 | 是 | `src/execution/tool-journal.mjs` `rowToInvocation()` 从 `result_json` 计算 | MSR1、MSR7；EV12 |
| 1000 条误判截断 | 是 | 移除 `list.length >= 1000`，仅识别显式截断合同 | MSR8 |
| Session Integrity 仅存在性检查 | 是 | `agent-session-store.mjs` `checkDetailedRelationships(scope)`；`src/index.mjs` 返回 `problems` | SID1–SID6；SIS1–SIS4 |
| `Number(null)` 历史 Deadline 边界 | 是 | `src/index.mjs`；`src/agent-engine/sessions/checkpoint-manager.mjs` | DAR1–DAR4；RDP1–RDP6 |

## 四、Hash 覆盖范围

- **Model Digest**：Request ID、Run/Session、Turn、Provider + `providerVerified`、Ledger State/Unknown、Turn/ProviderResult State、Usage、Response Ref/Hash、Action Snapshot ID/Hash、Engine Build、对账 Flags/Consistent，集合确定性排序；
- **Tool Digest**：Invocation ID、Run ID、Tool ID、Outcome、Authorization Decision Ref、Permit ID、Permit Consumed、Request Fingerprint、Result Ref/Hash/State、Started/Finished，集合确定性排序；
- **稳定事实**：排除 `finalizedAt`、随机 Verification ID、原始 Result 正文、Prompt、凭据；Manual Review 状态仍独立于技术 Evidence Hash。

## 五、Review / Complete 与事务边界

Model 对账 `conflict`/`unavailable`、Tool Result 缺失或 Hash 不可验证、Succeeded Invocation 无 `resultState='available'` 均拒绝 Review/Complete；Complete 前重新 finalize。
`Evidence Snapshot + Snapshot Hash + Finalization Event` 仍在 Work Store 单事务提交；不声称 Run Store、Session Store、Tool Journal、Usage Ledger、Work Store、Obsidian Vault 之间存在单一 ACID 事务，各事实源读取可用性与验证结果如实记录。

## 六、测试与 CI

本机：`npm run test:non-docker` **1478 tests / 1472 pass / 0 fail / 6 skip**；Windows sandbox **12/12**；AppContainer Integration **4/4**；WorkPackage→Run→Review **2/2**；全部 Demo（poc10–poc12:8）**13/13 exit 0**；`audit:legacy` ok=true。

## 六、Git 与 CI

- 分支：`feat/poc-12-8-evidence-source-reconciliation`
- 基线：`726de2220890425b0f1af0b84dc22d2b32f4bfb2`
- 提交：
  - `0915af0` feat(poc-12.8): evidence source reconciliation and deep session integrity
  - `b367c36` test(poc-12.8): add MSR/SID/DAR fault injection tests
  - `619200a` docs(poc-12.8): report, architecture, security, runbook, ADR-151..154, demo and CI
- 代码完成 HEAD：`619200a`（后续仅文档回填提交，不改变代码）

POC-12.2 非 Docker Workflow（`619200a`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51901151430

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51901151430/job/160464683909 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51901151430/job/160464684170 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51901151430/job/160464684326 |

POC-09 CI（Docker，`619200a`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51901151600
- Windows platform (DPAPI)：success
- Linux unit + integration / Linux Docker (real containers)：failure（既有真实失败保留：DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN；未修绿、未跳过、未放宽断言）
- DW9/DW10 错误映射未在本阶段修改，原测试保留原样。

## 七、未验证 / 仍受限能力

- Runtime Supervisor Resume 与 Controlled Worker Adapter `resume:false` 仍未开放；公开 Session Facade 不直接执行 Runtime Resume；
- 真实商业模型 API 未调用（Fake Provider only）；真实 Obsidian Vault 写入未验证；
- Root Enrollment 未执行；正式 Governance 未激活；Production Import 未开放；
- SQLite 敏感数据加密未完成；跨机器/跨用户 Windows Token/Job 边界未完整验证；
- Docker 真实失败保留（DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN、DW9/DW10 错误映射）；
- `production_readiness = not_ready`。

## 八、POC-13 准入

POC-12.8 关闭 Evidence 多事实源对账与 Session Integrity 深层校验缺口，具备进入 **POC-13 组织模型建设** 条件；仍不提前开放正式多 Agent 并行执行。

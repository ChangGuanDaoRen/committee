# POC-12.7：Session 内容授权与运行证据不可变性收口

> 基线：`27d2a32a5fa0c737fecf38c954e8885a0a8adc5c`（POC-12.6）
> 分支：`feat/poc-12-7-session-content-and-evidence-integrity`
> 状态：实施完成，待用户验收（`accepted_with_known_limitations`）

## 一、结论

POC-12.7 针对 POC-12.6 代码审查中的五项 P1 缺陷完成收口：

1. **Session 敏感内容独立授权**：新增固定动作 `runtime.run.checkpoint.content.read`；事件读与元数据读均不能获得完整内容；
2. **Session Integrity 范围一致**：`integrity` 结果与声明的 Principal + Committee 范围一致，不再拿全库结论冒充局部结果；
3. **Run Deadline 持久化事实**：`RunRequested` 与 `run_projection` 持久化原始预算与绝对 Deadline，重启与全局配置变更无法延长历史 Run；
4. **Model Turn 结果证据不可变**：已持久化结果字段不可覆盖，只允许 null → 确定值一次性补充；
5. **WorkPackage Evidence 完整性与稳定 Hash**：Model/Tool 查询失败显式不可用，Evidence Digest 覆盖关键授权/执行/模型事实，Manual Review 仍独立。

POC-12.7 验收建议：**通过（带已知限制）**。`production_readiness = not_ready`；POC-13 组织模型准入条件已具备，但正式多 Agent 并行执行仍需等 POC-13 组织模型完成后另行评估。

## 二、P1 缺陷关闭清单

| P1 问题 | 是否关闭 | 代码依据 | 测试依据 |
|---|---|---|---|
| Event Read 自动获得完整 Checkpoint 内容 | 是 | `src/authorization/action-catalog.mjs` 新增 `runtime.run.checkpoint.content.read`；`src/index.mjs` `latestCheckpoint` 内容与事件分离 | `tests/runtime/session-content-authority.test.mjs` SCA1–SCA6；`session-authority.test.mjs` SA1–SA9 |
| Integrity 局部计数 + 全库结论 | 是 | `src/agent-engine/sessions/agent-session-store.mjs` `checkIntegrity(scope)`；`src/index.mjs` `integrity` 明确 `integrityScope`/`status`/`unavailable` | `tests/runtime/session-integrity-scope.test.mjs` SIS1–SIS4；SA7 |
| Run Deadline 由当前全局配置重算 | 是 | `src/runtime/runtime-service.mjs` 规范化并持久化；`src/runtime/run-store-schema.mjs` v5；`run-store.mjs` 迁移与 Rebuild；`src/runtime/context/agent-context-resolver.mjs` fail-closed；`src/index.mjs` Parent Facts；`src/agent-engine/sessions/checkpoint-manager.mjs` min Deadline | `tests/runtime/run-deadline-persistence.test.mjs` RDP1–RDP6；`tests/runtime/restore-authority.test.mjs` RA6；`tests/agent-engine/recovery-budget.test.mjs` RB1–RB5；CR1–CR20；RS9/RT15 |
| Model Turn 结果字段可被覆盖 | 是 | `src/agent-engine/sessions/agent-session-store.mjs` `upsertModelTurn` 事务内逐字段不可变比较 | `tests/agent-engine/model-turn-immutability.test.mjs` MTI1–MTI9；ASB1–ASB3；DM1–DM6；PR1–PR6 |
| Model Store 查询失败伪装为空数组 | 是 | `src/index.mjs` `modelRequestLookup` 不再吞异常；`src/knowledge/work/work-service.mjs` `modelEvidenceStatus`/`toolEvidenceStatus` | `tests/knowledge/work-evidence-finalization.test.mjs` EV10–EV12 |
| Tool/Model 关键事实未纳入稳定 Hash | 是 | `src/knowledge/work/work-service.mjs` `finalizeEvidence` digest | EV9、EV12 |
| Readiness 调用者伪造恢复证明 | 是（回归） | `src/agent-engine/engine/engine-registry.mjs` 无 `checkpointRecoveryVerified` 参数 | ER2；SA8 |

## 三、关键实施事实

### 3.1 Session 内容授权

- `runtime.run.read`：Session 元数据、脱敏 Checkpoint 元数据；
- `runtime.run.events.read`：事件元数据（Event ID / Type / Sequence / Run / CreatedAt），**不返回 payload**；
- `runtime.run.checkpoint.content.read`：完整 Conversation Snapshot / Pending Action / Tool Results；
- 全部通过 Trusted ActorContext、Session 归属 Principal、Active Membership、Committee Scope、Organization Policy；不存在 Session 与无权 Session 统一 `RUNTIME_SESSION_FORBIDDEN`。

### 3.2 Integrity 范围

`checkIntegrity(scope)` 按 Session / Event / Checkpoint / Action Snapshot / Model Turn 关系验证范围内数据：
- 返回 `scope`、`integrityScope`、`status`、`ok`、`unavailable`、`reasons` 与范围内准确计数；
- 全库异常不进入局部结论，不泄露其他主体 ID 或异常类型；
- 不可用返回 `unavailable: true`、`ok: null`；
- 只读扫描，不修复。

### 3.3 Run Deadline 持久化与恢复

- 创建阶段：`maxWallClockMs` 严格整数 1..3600000；`RunRequested` 与 `run_projection` 保存 `originalMaxWallClockMs`、`originalDeadlineAt`，Event `recordedAt` 与 Projection `created_at` 同源；
- Schema v5 迁移：历史 Run 缺字段保持 NULL（unavailable），不得猜测或延长；
- Context Resolver 只接受 Run 持久化 Deadline；Parent Recovery Facts 同理；
- 恢复：`effectiveDeadline = min(originalRunDeadline, checkpointDeadline, currentAuthorizedDeadline)`；
- 现有 `constraints.maxInvocationMs` 语义为单次执行/调用约束，**不是 Run 级 Deadline**，本阶段未将其错误解释为 Run 总时长；缺少明确 Run 级授权约束时保持保守，不扩大时间。

### 3.4 Model Turn 不可变性

身份字段与结果证据字段在 SQLite 事务内逐字段不可变比较；`usage` 经 Canonical JSON 规范化；只允许 `null → 确定值` 补充；终态不可覆盖；并发更新只有一个一致事实。

### 3.5 Evidence 完整性与稳定 Hash

- `modelEvidenceStatus` / `toolEvidenceStatus` 显式区分 available / unavailable / truncated；异常不是空数组；
- Evidence Digest 覆盖 Source、Artifact、Run、Tool 授权/结果、Model Provider/Usage/Response/Action、Criteria 非人工评估；
- Manual Review 状态不进入技术 Evidence Hash；
- `Evidence Snapshot + Snapshot Hash + Finalization Event` 单事务保持不变；跨 Store 事实不声称单一 ACID 事务。

## 四、测试与 CI

本机：`npm run test:non-docker` **1460 tests / 1454 pass / 0 fail / 6 skip**；Windows sandbox **12/12**；AppContainer Integration **4/4**；WorkPackage→Run→Review **2/2**；全部 Demo（poc10–poc12:7）**12/12 exit 0**；`audit:legacy` ok=true。

## 四、Git 与 CI

- 分支：`feat/poc-12-7-session-content-and-evidence-integrity`
- 基线：`27d2a32a5fa0c737fecf38c954e8885a0a8adc5c`
- 提交：
  - `70ad1e2` feat(poc-12.7): content auth, scoped integrity, persisted deadline and evidence integrity
  - `e90bfc0` test(poc-12.7): add SCA/SIS/RDP/MTI/EV fault injection tests
  - `7c08e86` docs(poc-12.7): report, architecture, security, runbook, ADR-146..150, demo and CI
- 代码完成 HEAD：`7c08e86`（后续仅文档回填提交，不改变代码）

POC-12.2 非 Docker Workflow（`7c08e86`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51891707973

| Job | 结果 | 链接 |
|---|---|---|
| Windows non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51891707973/job/160434436896 |
| Linux non-docker | **success** | https://github.com/ChangGuanDaoRen/committee/actions/runs/51891707973/job/160434437016 |
| Docker scope notice | success（仅范围声明） | https://github.com/ChangGuanDaoRen/committee/actions/runs/51891707973/job/160434436602 |

POC-09 CI（Docker，`7c08e86`）：https://github.com/ChangGuanDaoRen/committee/actions/runs/51891707975
- Windows platform (DPAPI)：success
- Linux unit + integration / Linux Docker (real containers)：failure（既有真实失败保留：DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN；未修绿、未跳过、未放宽断言）
- DW9/DW10 错误映射未在本阶段修改，原测试保留原样。

## 五、未验证 / 仍受限能力（不得当作生产就绪）

- Runtime Supervisor Resume 与 Controlled Worker Adapter `resume:false` 仍未开放；公开 Session Facade 不直接执行 Runtime Resume；
- 真实商业模型 API 未调用（Fake Provider only）；
- 真实 Obsidian Vault 写入未验证（`live_write_not_verified`）；
- Root Enrollment 未执行（NOT ENROLLED）；正式 Governance 未激活；Production Import 未开放；
- SQLite 敏感数据加密未完成（`sqlite_encryption_unavailable`）；HMAC key 为本机文件而非 DPAPI；
- 跨机器、跨用户 Windows Token / Job 安全边界未完整验证；
- Docker 真实失败保留（DNS 未隔离、`/proc/1/root/etc/shadow` 可见、Root Filesystem UNKNOWN、DW9/DW10 错误映射），未修绿、未跳过、未放宽断言；
- `production_readiness = not_ready`。

## 六、POC-13 准入判断

POC-12.7 关闭单 Agent Session 内容授权、Integrity 范围、Run Deadline 持久化、Model Turn 证据不可变性与 Evidence 完整性五项 P1 问题，具备进入 **POC-13 组织模型建设** 的条件。

POC-13 仍按既定路线：Agent Principal / Membership / Role Assignment、Chair/Member 关系、Meeting/Agenda/Minutes/Resolution/Mandate/WorkPackage/Independent Review，主席身份与执行权限分离，职务不自动产生 Mandate，独立复核不能由执行者替代。**当前阶段不提前实现正式多 Agent 并行执行。**

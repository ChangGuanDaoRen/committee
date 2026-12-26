# POC-12.7 Session 内容授权与运行证据架构

## 1. Session 内容授权分层

```
runtime.run.read                → Session 元数据 + Checkpoint 元数据
runtime.run.events.read         → 事件元数据（无 payload）
runtime.run.checkpoint.content.read → 完整 Conversation / Pending Action / Tool Results
```
全部经 ActorContext → Session Owner → Active Membership → Committee → Organization Policy。

## 2. Scoped Integrity

`checkIntegrity({ principalId, committeeId })` 在 Session/Event/Checkpoint/ActionSnapshot/ModelTurn 关系上做范围内只读验证；全局检查与局部检查 `scope` 显式区分；不可用返回 `unavailable` 而非 `ok`。

## 3. Run Deadline 持久化事实

```
requestRun(maxWallClockMs)
  → 严格校验与规范化 originalMaxWallClockMs
  → createdAtMs + originalMaxWallClockMs = originalDeadlineAt
  → RunRequested 事件与 run_projection 同事务持久化
  → Context Resolver / Parent Recovery Facts 只读持久化事实
  → effectiveDeadline = min(originalRunDeadline, checkpointDeadline, currentAuthorizedDeadline)
```
当前全局配置只作为新 Run 创建时的预算上限输入，不覆盖历史事实。`constraints.maxInvocationMs` 是单次执行/调用约束，不解释为 Run 总时长。

## 4. Model Turn 不可变证据

事务内读取现有行 → 身份字段与结果证据字段逐字段比较 → 只允许 null → 确定值补充 → 单调状态机 → 条件更新/提交。Usage 经 Canonical JSON 规范化。

## 5. Evidence 完整性与稳定 Hash

跨事实域读取（Source / Artifact / Run / Tool Journal / Model Broker / Session Store）形成不可变 Evidence Snapshot，再在 Work Store 单事务提交 Snapshot + Snapshot Hash + Finalization Event。Digest 使用 Canonical JSON 与确定性排序，覆盖授权/执行/模型稳定事实；Manual Review 状态独立。

# POC-12.8 Evidence 多事实源对账架构

## 1. Model Evidence Collector

```
Parent Evidence Collector
  ├─ Usage Ledger (FileLedgerStore): reserve / dispatchStarted / settled / unknown / attempts / usage
  ├─ Agent Session Store: agent_model_turn（含 Parent 绑定 provider_id）
  └─ Agent Event: AgentModelRequestDispatched
        ↓ 逐 Request ID 对账
  { status: available|no_requests|conflict|unavailable, conflicts, records }
```

Provider 身份来自 Parent 受控 Adapter/Provider Registry，写入 `agent_model_turn.provider_id`（schema v4 兼容迁移）；Worker/响应正文不可自报。

## 2. Tool Result Evidence

`tool_journal_invocation.result_json` → Canonical JSON SHA-256 → `resultHash` + `tool-result:<id>:<hash16>` `resultRef` + `resultState`；Projection Rebuild 保持一致，原始正文不进入公开 Evidence。

## 3. Deep Session Integrity

范围只读检查 Session↔Checkpoint、实际 Conversation JSON SHA-256、Checkpoint↔Action Snapshot 全字段、Model Turn↔Action Snapshot、Event Sequence；公开 `problems` 与 `reasons`，不可用返回 `unavailable/ok:null`。

## 4. Deadline / Authorization

`originalDeadlineAt` 显式拒绝 null/0/非法值；`effectiveDeadline = min(originalRunDeadline, checkpointDeadline)`；当前授权体系无 Run 级 Deadline 语义，不把 `maxInvocationMs` 解释成 Run 总时长。

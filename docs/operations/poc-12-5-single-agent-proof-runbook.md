# POC-12.5 单 Agent 证明与恢复运行手册

## 1. 测试
```bash
npm ci
npm run audit:legacy
npm run test:non-docker
npm run sandbox:windows:test
node --test tests/runtime/windows-appcontainer-integration.test.mjs tests/runtime/workpackage-agent-loop.test.mjs
npm run poc12:5
```

## 2. 关键错误码与处置

| 错误码 | 含义 | 处置 |
|---|---|---|
| `RUNTIME_CONTEXT_INVALID` | 身份/Membership/Mandate/Manifest 不一致或缺失依赖 | 检查组织快照、Run 绑定与 WorkPackage |
| `RUNTIME_CONTEXT_SOURCE_CHANGED` / `WORK_SOURCE_UNVERIFIED` | 来源当前内容与 Manifest 不一致 | 重新准备 Context Manifest 与证据，不静默使用新版本 |
| `RUNTIME_CONTEXT_SOURCE_DENIED` | Knowledge Gate 拒绝或读取失败 | 检查 Mandate Source Scope 与来源可用性 |
| `RUNTIME_CONTEXT_MANIFEST_INVALID` | Manifest Hash/归属非法 | 重建 Manifest |
| `RUNTIME_CONTEXT_TOOL_SCOPE_INVALID` | 缺 Tool Registry/Authorizer | 修复依赖，不得默认允许 |
| `RUNTIME_RUN_IDEMPOTENCY_CONFLICT` | 同 Request ID 不同 Fingerprint | 使用新 Request ID 或排查调用方 |
| `RUNTIME_OUTBOX_MISSING` / `RUNTIME_OUTBOX_DUPLICATE` / `RUNTIME_OUTBOX_MISMATCH` | Outbox 不变量破坏 | 人工对账；不得直接启动 Adapter |
| `RUNTIME_OUTBOX_CLAIM_CONFLICT` | Outbox 被其他 Dispatcher 持有 | 等待/对账，不自动重派发 |
| `WORK_EVIDENCE_REQUIRED` | 缺少实时 finalizeEvidence | 先调用 `workPackages.finalizeEvidence` |
| `WORK_REVIEW_STALE` | 证据/Criteria 变化 | 重新生成证据并重新独立复核 |

## 3. 恢复与 Quarantine
- `agentSessions.restore({ sessionId, runStatus })` 返回 `resume` / `quarantine` / `fresh` 与 reasons；
- `quarantine` 时保留现场：`SNAPSHOT_HASH_MISMATCH`、`PENDING_ACTION_HASH_MISMATCH`、
  `MODEL_TURN_DISPATCH_STARTED`、`LEDGER_DISPATCH_UNSETTLED`、`TOOL_JOURNAL_UNSETTLED`、
  `DEADLINE_EXPIRED`、`RUN_OUTCOME_UNKNOWN` 均不得自动继续；
- `outcome_unknown` 只能经显式 reconciliation 收敛。

## 4. 诊断输出
只显示 Run/Session/Checkpoint 状态、Hash、Invocation ID、Budget/Deadline 与就绪度标签；
不输出 API Key、Cookie、Prompt 正文、Vault 正文或凭据。

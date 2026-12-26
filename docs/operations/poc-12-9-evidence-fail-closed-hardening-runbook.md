# POC-12.9 运行手册

## 1. Model Evidence 状态
`finalizeEvidence()` 三事实源（Usage Ledger、Agent Session Store、Agent Event）逐 Request ID 对账：
- `no_requests`：全部 Run 均成功读取且确实无请求；
- `available`：有实际请求且全部 Run 对账一致；
- `conflict`：任一来源缺失/状态/Usage/Provider/Event 异常（稳定 `MODEL_RECONCILE_CONFLICT:*`）；
- `unavailable`：任一必需来源不可读或历史证据不足（稳定 `MODEL_EVIDENCE_UNAVAILABLE:*`）。
`conflict`/`unavailable` 均拒绝 Review/Complete；多 Run 状态单调降级。

## 2. Provider 与 Usage
Provider 由 Parent Broker 按 `requestId` 绑定，不接受 Worker/响应正文自报。v2 Ledger 提供请求级 `settlements[]` 与 `usageSource`；v1 历史 Ledger 无请求级明细时为 `HISTORICAL_USAGE_UNAVAILABLE`，不得伪造。

## 3. Tool Evidence
`truncated:true`、`complete:false`、`resultState='corrupt'`、succeeded 无有效 Result Hash 均不可用；超过 1000 条完整读取不误判截断；Evidence 不含原始结果正文。

## 4. Session Integrity
`agentSessions.integrity()` 返回 `scope`、`integrityScope`、`status`、`ok`、`unavailable`、`problems`、`reasons`。必需 Hash/Action Snapshot 缺失或畸形 JSON 返回稳定问题；只读，不修复；不可用返回 `ok:null`。

## 5. Deadline / Authorization
`originalDeadlineAt` null/0/空串/非法值一律 Quarantine `ORIGINAL_RUN_DEADLINE_UNAVAILABLE`；重启与全局预算变化不延长历史 Run。`maxInvocationMs` 不是 Run 总时长，不伪造 `authorizedDeadlineAt`。

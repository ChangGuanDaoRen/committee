# POC-12.8 运行手册

## 1. Model Evidence 对账
`workPackages.finalizeEvidence()` 通过 Parent-Owned Collector 逐 Request ID 对账 Usage Ledger、Agent Session Store Model Turn 与 Agent Event。
- `available`：事实源可读且逐请求一致；
- `no_requests`：事实源可读且确实无请求；
- `conflict`：单侧缺失/状态/Usage/Provider 不一致，Review/Complete 拒绝；
- `unavailable`：读取失败，不得当作空证据。

## 2. Tool Evidence
Tool Journal 从真实持久化 `result_json` 计算 `resultHash`/`resultRef`/`resultState`，Evidence Snapshot 不包含原始结果正文。`succeeded` 但无可用 Result Hash 时拒绝 Review/Complete；显式截断标记 `toolEvidenceTruncated=true`。

## 3. Session Integrity
`agentSessions.integrity(actor, { committeeId })` 返回 `scope`、`integrityScope`、`status`、`ok`、`unavailable`、`problems`、`reasons` 与范围内计数。只读检查，不修复；`unavailable` 不等于通过。

## 4. Deadline / Authorization
`originalDeadlineAt=null` 或非法时 Quarantine `ORIGINAL_RUN_DEADLINE_UNAVAILABLE`；不得用当前全局配置补造。恢复实时核验 Membership、Mandate、Source/Tool Scope、Engine Build；`maxInvocationMs` 不是 Run 总时长。

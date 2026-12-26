# ADR-139：Parent-Owned Recovery Facts

## 状态
Accepted（POC-12.6）

## 决策
恢复资格评估只接受业务参数 `{ sessionId, runId?, reason? }`。Runtime Facts 由 Parent 从以下来源重新读取：
Run 投影/状态/Dispatch/Outbox、Usage Ledger、Tool Journal、Session Store、Organization Store。
调用者提供的 `runtimeFacts`、`expected`、`runStatus`、`engineBuild`、`deadlineAt`、`ledger`、`journal`
一律忽略。

Session 存在但 Run 缺失/不可读/Run ID 不一致 → `RUN_NOT_FOUND` / `RUN_FACTS_UNAVAILABLE` /
`SESSION_RUN_MISMATCH` Quarantine；Ledger/Journal/Context 不可用 → 对应 Quarantine。
恢复前重新构建 Parent Context Authority（身份/Membership/Mandate/Manifest/Source/Tool/Build）。

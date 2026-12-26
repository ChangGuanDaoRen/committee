# ADR-155：Request-Level Usage Settlement Evidence and Historical Compatibility

## 状态
Accepted（POC-12.9）

## 决策
Usage Ledger Snapshot 显式升至 v2，新增按 `requestId` 归属的 `settlements[]`（`outcome`、`usage.inputTokens/outputTokens/totalTokens`、`usageSource` 为 `provider_reported` 或 `estimated`、`providerId`、`at`、`reason`）与 `requestProviders`、`settlementsAvailable`。

- `settle()` 与 `fail()` 在保留原 Request ID 幂等、预算/累计语义的前提下写入请求级结算记录；不释放 UNKNOWN 预留预算，不自动重发请求。
- Collector 逐 Request ID 对账 Model Turn Usage 与 Ledger 请求级结算记录，并核对请求级结算之和与 Run 级累计一致；不一致生成稳定 `USAGE_MISMATCH` / `LEDGER_TOTAL_USAGE_MISMATCH` 等冲突。
- `usage-ledger-store.mjs` 向后兼容读取 v1/v2；v1 历史快照恢复 `settlementsAvailable=false`，不反向虚构请求级明细；Evidence 对 `HISTORICAL_USAGE_UNAVAILABLE` fail-closed。

## 理由
POC-12.8 仅在单请求时用 Run 级累计 Token 比较 Usage，无法证明多请求分别结算正确。请求级证据使多请求对账成为真实事实核验。

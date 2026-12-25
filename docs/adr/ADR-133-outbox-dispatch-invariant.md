# ADR-133：Dispatch Outbox 严格不变量与线性化

## 状态
Accepted（POC-12.5）

## 决策
可派发 Run 必须恰好有一条 Outbox，且 Run ID / Adapter ID / Request Fingerprint 一致。
状态机：`pending|retryable → claimed → dispatching → delivered | outcome_unknown`，
每一步用条件 UPDATE（`transitionOutbox`）实现线性化点。

拒绝派发（不启动 Adapter）：
- Outbox 缺失 / 重复 / 绑定不一致；
- Outbox 已被其他 Dispatcher Claim 或正在 dispatching；
- 已存在 `RunDispatchStarted`（转 outcome_unknown，不重派发）；
- Run 已终态。

Lease 过期不会导致自动重启 Worker；`reconcileRun` 只把不可观察的派发标为 outcome_unknown。

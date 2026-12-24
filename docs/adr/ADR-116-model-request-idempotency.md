# ADR-116：Model Request ID 幂等与持久化派发事实

- 状态：已实施（POC-12.2）
- 日期：2026-12-24

Broker 按 `runId::requestId` 去重 inFlight/completed；Ledger 在 Provider
调用前持久化 `reserved → dispatch_started`；重启恢复将 dispatch_started 未结算
请求保守转 UNKNOWN，禁止自动重发。

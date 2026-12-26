# POC-12.9 Evidence Fail-Closed 架构

## 1. 三事实源 Model Evidence Collector

```
Parent Evidence Collector
  ├─ Usage Ledger v2: reserve / dispatchStarted / settled / unknown / attempts /
  │                    settlements[requestId] / requestProviders / settlementsAvailable
  ├─ Agent Session Store: agent_model_turn(provider_id, usage, hashes, state)
  └─ Agent Event: AgentModelRequestDispatched（必需）
       ↓ 逐 Request ID 对账 + 请求级 Usage 与 Run 级累计对账
  status: unavailable | conflict | no_requests | consistent
```
任何必需来源读取失败→`unavailableSources` 非空→`unavailable`；Event 单边/重复/非法、三源任一缺失/状态/Usage/Provider 不一致→`conflict`。WorkService 单调聚合多 Run 状态并保存 `modelReconciliations[]`。

## 2. Parent Provider Request Binding

`Model Broker` 校验并派发 `request.providerId` → `onRequestProvider({runId, requestId, providerId})` → Parent `modelRequestProviders` + Ledger `requestProviders` + `agent_model_turn.provider_id` → Collector 三方核对。Worker/响应正文不可自报 Provider；不再使用配置列表首项推断。

## 3. Tool Result Evidence

`tool_journal_invocation.result_json` → Canonical JSON SHA-256 → `resultHash`/`resultRef`/`resultState`（available/missing/unknown/no_result/corrupt）；Projection Rebuild 保持一致；显式截断与损坏 JSON 均不可用，Raw 正文不进入 Snapshot。

## 4. Session Integrity

范围只读检查 Session↔Checkpoint、实际 Conversation JSON SHA-256、必需 Hash 格式、Pending Action / Action Snapshot 全字段、Model Turn 必需 Action Snapshot、Event Sequence；畸形 JSON 返回稳定问题代码，公开 `problems` 与 `reasons`。

## 5. Deadline / Authorization

`originalDeadlineAt` 拒绝 null/0/空串/非法值；非终态 Run 重启与全局配置变化仍使用持久化原始 Deadline；`Mandate.constraints.maxInvocationMs` 仅为单次调用约束，不伪造 Run 级 `authorizedDeadlineAt`。

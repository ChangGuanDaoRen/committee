# ADR-156：Parent Provider Per-Request Binding

## 状态
Accepted（POC-12.9）

## 决策
废弃 `modelProvidersOption[0].providerId` 作为全局 Provider 推断。Parent 在 Model Broker 校验并派发 `request.providerId` 后，通过 `onRequestProvider({ runId, requestId, providerId })` 按 Request ID 绑定实际 Provider，并写入：
- Usage Ledger `requestProviders` / `attempts[].providerId` / `settlements[].providerId`；
- Agent Session Store `agent_model_turn.provider_id`；
- Evidence Collector 的 `parentProviderId` / `ledgerProviderId` / `providerId` / `providerVerified`。

Worker 与模型响应正文不可自报 Provider；单 Provider 配置仍保持兼容，多 Provider 多 Request ID 可逐条验证，篡改任一来源均产生 `PROVIDER_MISMATCH` / `PROVIDER_UNVERIFIABLE`。`normalizeModelResponse()` 保留可信 Broker 的 `usageConfidence`，但不接受响应正文 Provider 身份。

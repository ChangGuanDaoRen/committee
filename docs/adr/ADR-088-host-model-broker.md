# ADR-088：Host Model Broker，Worker 不直接访问模型网络

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

Worker 通过 `bridge.model.request` 请求宿主 Broker；Broker 校验 Run 状态、Provider 白名单、
请求大小、Token/请求数/墙钟预算后调用 Provider。Worker 不能指定 baseURL/endpoint/header/apiKey/proxy。

## 理由

Worker 在零网络 AppContainer 中运行，模型请求必须由可信宿主代理；否则要么开放网络，要么把凭据交给 Worker。

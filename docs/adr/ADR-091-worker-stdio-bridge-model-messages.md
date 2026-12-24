# ADR-091：Worker stdio Bridge 扩展 model.request/response

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

Bridge 协议新增 `bridge.model.request` / `bridge.model.response`，与 `bridge.tool.request/response` 相同的
messageId/requestId/runId/sequence 约束；拒绝未知类型、重复 messageId、超大消息、坏 JSON。

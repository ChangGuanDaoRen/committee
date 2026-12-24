# ADR-117：Bridge 协议违规 fail-closed

- 状态：已实施（POC-12.2）
- 日期：2026-12-24

非法 JSON、重复 messageId、未知消息类型、runId 不匹配等触发 Run Supervisor
终止 Worker 并标记 outcome_unknown；与正常业务错误区分。

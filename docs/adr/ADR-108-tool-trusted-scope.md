# ADR-108：Tool Request 使用 Parent 可信 Scope

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

Worker 只能提交 toolId 与 args；principalId/membershipId/committeeId/mandateIds/
workId/runId/proof/resource/sourceScope/allowedSourceIds/budget/endpoint/apiKey 等
由 Parent 决定。工具参数中出现这些字段一律拒绝；resource 不采信 Worker。

# ADR-093：Run 级模型/工具/Artifact 预算

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

预算包含 maxModelRequests / maxInputTokens / maxOutputTokens / maxTotalTokens /
maxWallClockMs / maxOutputBytes / maxArtifactBytes / maxToolInvocations / maxConcurrentRuns。
超预算阻止新请求，保留 Run 状态，不伪造成功；成本无可靠价格时显示 unknown。

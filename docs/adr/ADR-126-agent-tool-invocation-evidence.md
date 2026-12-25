# ADR-126：Agent Tool Invocation Evidence

## 状态
Accepted（POC-12.4）

## 决策
- Worker 只报告 `AgentToolCallRequested`，不得生成 `AgentToolCallAuthorized`。
- Tool Call ID 由 Agent Turn 产生；Parent 生成稳定 `invocationId = f(runId, toolCallId)`。
- Tool Gateway 的 Invocation 记录是唯一授权/执行事实。
- Agent Event Journal 记录真实 `invocationId`、outcome、policy decision ref；不记录 Worker 自报授权。
- 相同 invocationId + fingerprint 重放返回既有结果，不重复执行；UNKNOWN 不重试。

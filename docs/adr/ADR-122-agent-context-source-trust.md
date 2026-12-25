# ADR-122：Agent Context 与 Source Trust Boundary

## 状态
Accepted（POC-12.3）

## 决策
- Context Builder 只接受 Parent 授权的 Source Scope；越界来源直接拒绝。
- 所有来源正文只进入 `<untrusted-source>` 分区，绝不进入 System Policy。
- 工具结果进入 `<tool-result trust="untrusted">`，不得提升权限。
- System Policy 只来自 `src/agent-engine/prompts/system-policy.mjs`。
- Context Manifest 的每个来源记录 SHA-256，可追溯。
- Context 超限时优先压缩历史对话，保留系统政策、任务目标、当前状态、关键来源引用与授权限制。

## 后果
Prompt Injection 不能把文档文字变成系统指令；模型看到的授权只是上下文，真实权限仍由 Host Policy Gate 与 Tool Gateway 判定。

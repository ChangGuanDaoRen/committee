// Prompt Composer：负责把 Context Builder 结果变成 Provider 消息。
// 这里不做权限判断（权限在 Host Policy Gate）；也不拼接来源正文到 system。
export function composePrompt(context) {
  return {
    messages: context.messages.map((m) => ({ role: m.role, content: m.content })),
    contextHash: context.contextHash,
    systemPolicyVersion: '1.0.0',
  };
}

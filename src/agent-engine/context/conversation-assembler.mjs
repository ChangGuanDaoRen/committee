// 会话消息装配：只做结构组装，不信任任何外部内容为 system 指令。
export function assembleConversation({ systemPolicy, taskContext, history = [], toolResults = [], sourceContext = '' } = {}) {
  const messages = [];
  if (systemPolicy) messages.push({ role: 'system', content: String(systemPolicy) });
  const userParts = [];
  if (taskContext) userParts.push(`<task>\n${taskContext}\n</task>`);
  if (sourceContext) userParts.push(`<untrusted-sources>\n${sourceContext}\n</untrusted-sources>`);
  if (userParts.length > 0) messages.push({ role: 'user', content: userParts.join('\n\n') });
  for (const item of history) {
    if (!item || typeof item !== 'object') continue;
    messages.push({ role: item.role === 'assistant' ? 'assistant' : 'user', content: String(item.content ?? '') });
  }
  for (const item of toolResults) {
    messages.push({ role: 'user', content: `<tool-result tool-id="${escapeAttr(item.toolId)}" trust="untrusted">\n${String(item.content ?? '').slice(0, 8000)}\n</tool-result>` });
  }
  return messages;
}

function escapeAttr(v) { return String(v ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c])); }

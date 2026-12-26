// 把不同 Provider 的响应收敛成统一结构；不允许 Provider 自报身份或授权字段。
export function normalizeModelResponse(raw) {
  if (raw === null || raw === undefined) return { text: '', usage: null, finishReason: 'unknown', providerReported: false };
  if (typeof raw === 'string') return { text: raw, usage: null, finishReason: 'unknown', providerReported: false };
  if (typeof raw !== 'object') return { text: String(raw), usage: null, finishReason: 'unknown', providerReported: false };
  const text = typeof raw.text === 'string' ? raw.text
    : typeof raw.content === 'string' ? raw.content
      : typeof raw.output_text === 'string' ? raw.output_text
        : Array.isArray(raw.content) ? raw.content.filter((x) => x?.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('')
          : '';
  const usageConfidence = raw.usageConfidence === 'estimated' ? 'estimated'
    : (raw.usageConfidence === 'provider_reported' ? 'provider_reported' : (raw.usage ? 'provider_reported' : null));
  const usage = raw.usage && typeof raw.usage === 'object' ? {
    inputTokens: Number.isInteger(raw.usage.inputTokens) ? raw.usage.inputTokens : null,
    outputTokens: Number.isInteger(raw.usage.outputTokens) ? raw.usage.outputTokens : null,
    totalTokens: Number.isInteger(raw.usage.totalTokens) ? raw.usage.totalTokens : null,
    source: usageConfidence === 'estimated' ? 'estimated' : 'provider_reported',
  } : null;
  return {
    text, usage, usageConfidence,
    finishReason: typeof raw.finishReason === 'string' ? raw.finishReason : 'unknown',
    providerReported: true,
  };
}

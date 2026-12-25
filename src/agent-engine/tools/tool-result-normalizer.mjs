// 工具结果标准化；工具结果永远是 UNTRUSTED，不能提升自身权限。
export function normalizeToolResult(raw) {
  if (raw === null || raw === undefined) return { ok: false, outcome: 'failed', content: '', reasonCodes: ['EMPTY_RESULT'], trust: 'untrusted' };
  if (typeof raw !== 'object') return { ok: false, outcome: 'failed', content: String(raw).slice(0, 8000), reasonCodes: ['NON_OBJECT_RESULT'], trust: 'untrusted' };
  const ok = raw.ok === true;
  const outcome = typeof raw.outcome === 'string' ? raw.outcome : (ok ? 'succeeded' : 'failed');
  return {
    ok, outcome,
    invocationId: typeof raw.invocationId === 'string' ? raw.invocationId : null,
    content: typeof raw.result === 'string' ? raw.result.slice(0, 8000) : JSON.stringify(raw.result ?? null).slice(0, 8000),
    reasonCodes: Array.isArray(raw.reasonCodes) ? raw.reasonCodes.map(String).slice(0, 20) : [],
    trust: 'untrusted',
    outcomeUnknown: raw.outcomeUnknown === true || outcome === 'outcome_unknown',
  };
}

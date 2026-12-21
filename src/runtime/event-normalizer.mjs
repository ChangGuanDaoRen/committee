// Adapter 事件标准化（POC-04）。
//
// 为什么不直接透传 my-agent 的内部事件：
// - 那是它的私有格式，换 Runtime 就失效。
// - 里面可能有 thinking 正文、完整工具参数等不该进 Run Store 的内容。
// 所以这里定义 Committee 自己的 Adapter Event 合同，并做脱敏。

import crypto from 'node:crypto';
import { RuntimeError, RUNTIME_ERROR } from './contracts.mjs';

export const ADAPTER_EVENT_VERSION = 1;

/** 标准化的 Adapter 事件种类。 */
export const ADAPTER_EVENT_KINDS = Object.freeze([
  'accepted',
  'started',
  'progress',
  'output_delta',
  'tool_requested',
  'tool_completed',
  'waiting',
  'resumed',
  'completed',
  'failed',
  'cancelled',
  'outcome_unknown',
]);

export const ADAPTER_EVENT_KIND_SET = new Set(ADAPTER_EVENT_KINDS);

/**
 * 禁止出现在 Run Event payload 里的字段名。
 * 命中即剥离（不是报错——Adapter 可能无意带上，剥离比崩溃更稳）。
 */
const FORBIDDEN_FIELD_PATTERNS = [
  /api[_-]?key/i,
  /^authorization$/i,
  /^cookie$/i,
  /password/i,
  /secret/i,
  /private[_-]?key/i,
  /token/i,
  /credential/i,
  /^env$/i,
  /environment/i,
  /reasoning/i,
  /thinking/i,
  /chain[_-]?of[_-]?thought/i,
];

function isForbiddenField(key) {
  return FORBIDDEN_FIELD_PATTERNS.some((re) => re.test(key));
}

/**
 * 递归脱敏：剥离敏感字段，限制字符串长度，限制嵌套深度。
 */
export function sanitizePayload(value, { depth = 0, maxStringLength = 2000 } = {}) {
  if (depth > 6) return '[truncated:depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > maxStringLength
      ? `${value.slice(0, maxStringLength)}…[truncated:${value.length}]`
      : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => sanitizePayload(item, { depth: depth + 1, maxStringLength }));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      if (isForbiddenField(key)) continue;
      out[key] = sanitizePayload(v, { depth: depth + 1, maxStringLength });
    }
    return out;
  }
  return String(value).slice(0, 200);
}

/**
 * 把一个原始 Adapter 事件规范化为 Committee 合同。
 *
 * @param {object} raw
 * @param {object} ctx { runId, adapterId, adapterVersion, sequence }
 */
export function normalizeAdapterEvent(raw, { runId, adapterId, adapterVersion, sequence }) {
  if (!raw || typeof raw !== 'object') {
    throw new RuntimeError('Adapter 事件必须是对象', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  }
  const kind = raw.kind ?? raw.type;
  if (!ADAPTER_EVENT_KIND_SET.has(kind)) {
    throw new RuntimeError(`未知 Adapter 事件种类：${String(kind)}`, {
      code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: { kind },
    });
  }
  if (typeof runId !== 'string' || runId === '') {
    throw new RuntimeError('规范化事件缺少 runId', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  }
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new RuntimeError('规范化事件需要正整数 sequence', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  }

  return Object.freeze({
    eventId: raw.eventId ?? `adev-${crypto.randomBytes(10).toString('hex')}`,
    eventVersion: ADAPTER_EVENT_VERSION,
    adapterId,
    adapterVersion,
    runId,
    externalRunId: raw.externalRunId ?? null,
    sequence,
    occurredAt: raw.occurredAt ?? new Date().toISOString(),
    kind,
    status: raw.status ?? null,
    correlationId: raw.correlationId ?? null,
    payload: sanitizePayload(raw.payload ?? {}),
  });
}

/**
 * 判断该 Adapter 事件是否需要写入 Run Event Store。
 *
 * output_delta 这类高频增量不逐条入 Store（会撑爆事件表），
 * 只入 progress 摘要与终态。完整输出走 Artifact。
 */
export function shouldPersistToRunStore(kind) {
  return kind !== 'output_delta';
}

/** Adapter 事件 → Run Store 事件类型映射。 */
export function runEventTypeOf(kind, status = null) {
  switch (kind) {
    case 'accepted': return 'RunAccepted';
    case 'started': return 'RunStarted';
    case 'progress': return 'RunProgressObserved';
    case 'waiting': return 'RunWaiting';
    case 'resumed': return 'RunResumed';
    case 'completed': return 'RunCompleted';
    case 'failed': return 'RunFailed';
    case 'cancelled': return 'RunCancelled';
    case 'outcome_unknown': return 'RunOutcomeUnknown';
    case 'tool_requested':
    case 'tool_completed':
      return 'RunProgressObserved';
    default:
      void status;
      return 'RunProgressObserved';
  }
}

// 每 Run 的 Model Usage Ledger（POC-12.1）。
//
// 解决的问题：POC-12 的预算检查与记账都在 Provider 调用之后，多个并发请求
// 可以同时通过检查；失败/超时请求完全不计入，重启后也无从恢复。
//
// 本 Ledger 先预留、再派发、后结算。所有变更按 requestId 幂等；调用方可以
// 把 snapshot() 写入持久层，重启后 restore() 恢复。
import { ModelError, MODEL_ERROR } from './model-errors.mjs';

const MAX_REASONABLE_TOKENS = 10_000_000;
const MAX_REASONABLE_MS = 24 * 3600 * 1000;
const BUDGET_KEYS = Object.freeze([
  'maxModelRequests', 'maxInputTokens', 'maxOutputTokens', 'maxTotalTokens', 'maxWallClockMs',
  'maxOutputBytes', 'maxArtifactBytes', 'maxToolInvocations', 'maxConcurrentRuns',
]);

function invalidBudget(message) {
  return new ModelError(`Budget 非法：${message}`, { code: 'MODEL_BUDGET_INVALID' });
}

export function validateBudget(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidBudget('必须是对象');
  for (const key of BUDGET_KEYS) {
    if (!(key in input)) throw invalidBudget(`缺少 ${key}`);
    const value = input[key];
    if (!Number.isInteger(value) || !Number.isFinite(value) || value < 0) throw invalidBudget(`${key} 必须是非负整数`);
    if (key === 'maxWallClockMs' && (value <= 0 || value > MAX_REASONABLE_MS)) throw invalidBudget(`${key} 超出范围`);
    if (key !== 'maxWallClockMs' && value > MAX_REASONABLE_TOKENS) throw invalidBudget(`${key} 超出范围`);
  }
  if (input.maxInputTokens + input.maxOutputTokens > input.maxTotalTokens) {
    throw invalidBudget('maxInputTokens + maxOutputTokens 不得超过 maxTotalTokens');
  }
  if (input.maxModelRequests === 0) throw invalidBudget('maxModelRequests 必须至少为 1');
  if (input.maxConcurrentRuns === 0) throw invalidBudget('maxConcurrentRuns 必须至少为 1');
  return true;
}

/** 保守 Token 估算：优先 UTF-8 字节 / 3，绝不假装是 Provider 精确值。 */
export function estimateTokensConservative(text) {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8');
  return Math.max(1, Math.ceil(bytes / 3));
}

function finiteNonNegativeInt(value, fallback) {
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) return fallback;
  if (value > MAX_REASONABLE_TOKENS) return fallback;
  return value;
}

export function createUsageLedger({
  budget,
  startedAt = Date.now(),
  deadlineAt = null,
  now = () => Date.now(),
  snapshot = null,
} = {}) {
  if (!budget || typeof budget !== 'object') {
    throw new ModelError('UsageLedger 需要 budget', { code: MODEL_ERROR.REQUEST_INVALID });
  }
  validateBudget(budget);
  const state = {
    budget: Object.freeze({ ...budget }),
    startedAt,
    deadlineAt: deadlineAt ?? (startedAt + Number(budget.maxWallClockMs ?? 120000)),
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    unknownRequests: 0,
    requestedTokens: 0,
    attempts: [],
    reservations: new Map(),
    settled: new Set(),
    dispatchStarted: new Set(),
    // POC-12.9：按 Request ID 归属的结算证据（v2）；v1 历史快照无此证据 → settlementsAvailable=false。
    settlements: new Map(),
    requestProviders: new Map(),
    settlementsAvailable: true,
    version: 2,
  };
  if (snapshot) restore(snapshot);

  function deadlineRemaining() {
    return state.deadlineAt - now();
  }

  function assertActive() {
    if (deadlineRemaining() <= 0) {
      throw new ModelError('Run 已超过绝对 Deadline', {
        code: MODEL_ERROR.BUDGET_EXCEEDED, details: { deadlineAt: state.deadlineAt },
      });
    }
  }

  function reserved() {
    let input = 0; let output = 0;
    for (const r of state.reservations.values()) { input += r.inputTokens; output += r.maxOutputTokens; }
    return { input, output, count: state.reservations.size };
  }

  /** 预留预算。同步执行，JS 单线程内原子；重复 requestId 返回同一预留。 */
  function reserve({ requestId, inputTokens, maxOutputTokens }) {
    if (typeof requestId !== 'string' || requestId === '') {
      throw new ModelError('reserve 需要 requestId', { code: MODEL_ERROR.REQUEST_INVALID });
    }
    if (state.reservations.has(requestId)) return { ...state.reservations.get(requestId), replay: true };
    if (state.settled.has(requestId)) {
      throw new ModelError('请求已结算，不能重复预留', { code: MODEL_ERROR.REQUEST_INVALID, details: { requestId } });
    }
    assertActive();
    const b = state.budget;
    const r = reserved();
    const nextRequests = state.requests + r.count + 1;
    if (nextRequests > b.maxModelRequests) {
      throw new ModelError(`模型请求数超过预算 ${b.maxModelRequests}`, { code: MODEL_ERROR.BUDGET_EXCEEDED });
    }
    if (state.inputTokens + r.input + inputTokens > b.maxInputTokens) {
      throw new ModelError(`输入 Token 超过预算 ${b.maxInputTokens}`, { code: MODEL_ERROR.BUDGET_EXCEEDED });
    }
    if (state.outputTokens + r.output + maxOutputTokens > b.maxOutputTokens) {
      throw new ModelError(`输出 Token 超过预算 ${b.maxOutputTokens}`, { code: MODEL_ERROR.BUDGET_EXCEEDED });
    }
    if (state.totalTokens + r.input + r.output + inputTokens + maxOutputTokens > b.maxTotalTokens) {
      throw new ModelError(`总 Token 超过预算 ${b.maxTotalTokens}`, { code: MODEL_ERROR.BUDGET_EXCEEDED });
    }
    const reservation = {
      requestId, inputTokens, maxOutputTokens, reservedAt: now(),
      estimatedOnly: true, attempt: state.attempts.length + 1,
    };
    state.reservations.set(requestId, reservation);
    state.requests += 1;
    state.attempts.push({ requestId, phase: 'reserved', at: new Date(now()).toISOString(), outcome: 'pending' });
    return { ...reservation, replay: false };
  }

  /** 标记已真实派发 Provider 之前的状态；必须先持久化。 */
  function markDispatchStarted(requestId, { providerId = null } = {}) {
    const reservation = state.reservations.get(requestId);
    if (!reservation) throw new ModelError('没有对应的预算预留', { code: MODEL_ERROR.REQUEST_INVALID, details: { requestId } });
    state.dispatchStarted.add(requestId);
    if (providerId !== null && providerId !== undefined) state.requestProviders.set(requestId, providerId);
    const attempt = state.attempts.find((a) => a.requestId === requestId && a.outcome === 'pending');
    if (attempt) {
      attempt.phase = 'dispatch_started'; attempt.dispatchStartedAt = new Date(now()).toISOString();
      if (providerId !== null && providerId !== undefined) attempt.providerId = providerId;
    }
    return true;
  }

  /** 成功响应结算（幂等）。usage 必须已通过 validateProviderUsage。 */
  function settle(requestId, usage, { providerId = null, usageSource = 'estimated' } = {}) {
    if (state.settled.has(requestId)) return { replay: true };
    const reservation = state.reservations.get(requestId);
    if (!reservation) {
      throw new ModelError('没有对应的预算预留', { code: MODEL_ERROR.REQUEST_INVALID, details: { requestId } });
    }
    state.reservations.delete(requestId);
    state.settled.add(requestId);
    const inputAdd = finiteNonNegativeInt(usage?.inputTokens, reservation.inputTokens);
    const outputAdd = finiteNonNegativeInt(usage?.outputTokens, reservation.maxOutputTokens);
    const totalAdd = finiteNonNegativeInt(usage?.totalTokens, inputAdd + outputAdd);
    state.inputTokens += inputAdd;
    state.outputTokens += outputAdd;
    state.totalTokens += totalAdd;
    if (providerId !== null && providerId !== undefined) state.requestProviders.set(requestId, providerId);
    state.settlements.set(requestId, {
      requestId, outcome: 'settled',
      usage: { inputTokens: inputAdd, outputTokens: outputAdd, totalTokens: totalAdd },
      usageSource: usageSource === 'provider_reported' ? 'provider_reported' : 'estimated',
      providerId: providerId ?? state.requestProviders.get(requestId) ?? null,
      at: new Date(now()).toISOString(),
    });
    markAttempt(requestId, 'settled');
    return { replay: false };
  }

  /** 失败/取消结算：请求数已计入；token 预留释放；unknown 保守计入预留。 */
  function fail(requestId, { unknown = false, reason = null, providerId = null } = {}) {
    if (state.settled.has(requestId)) return { replay: true };
    const reservation = state.reservations.get(requestId);
    if (!reservation) throw new ModelError('没有对应的预算预留', { code: MODEL_ERROR.REQUEST_INVALID, details: { requestId } });
    state.reservations.delete(requestId);
    state.settled.add(requestId);
    if (providerId !== null && providerId !== undefined) state.requestProviders.set(requestId, providerId);
    if (unknown) {
      state.unknownRequests += 1;
      state.inputTokens += reservation.inputTokens;
      state.outputTokens += reservation.maxOutputTokens;
      state.totalTokens += reservation.inputTokens + reservation.maxOutputTokens;
      state.settlements.set(requestId, {
        requestId, outcome: 'unknown',
        usage: {
          inputTokens: reservation.inputTokens,
          outputTokens: reservation.maxOutputTokens,
          totalTokens: reservation.inputTokens + reservation.maxOutputTokens,
        },
        usageSource: 'reserved_unknown',
        providerId: providerId ?? state.requestProviders.get(requestId) ?? null,
        at: new Date(now()).toISOString(), reason: reason ?? null,
      });
    } else {
      state.settlements.set(requestId, {
        requestId, outcome: 'failed', usage: null, usageSource: null,
        providerId: providerId ?? state.requestProviders.get(requestId) ?? null,
        at: new Date(now()).toISOString(), reason: reason ?? null,
      });
    }
    markAttempt(requestId, unknown ? 'unknown' : 'failed', reason);
    return { replay: false, unknown };
  }

  function markAttempt(requestId, outcome, reason = null) {
    const attempt = state.attempts.find((a) => a.requestId === requestId && a.outcome === 'pending');
    if (attempt) { attempt.outcome = outcome; attempt.finishedAt = new Date(now()).toISOString(); attempt.reason = reason; }
  }

  function status() {
    const b = state.budget;
    const r = reserved();
    return Object.freeze({
      maxModelRequests: b.maxModelRequests,
      usedModelRequests: state.requests,
      remainingModelRequests: Math.max(0, b.maxModelRequests - state.requests),
      maxInputTokens: b.maxInputTokens,
      usedInputTokens: state.inputTokens,
      reservedInputTokens: r.input,
      maxOutputTokens: b.maxOutputTokens,
      usedOutputTokens: state.outputTokens,
      reservedOutputTokens: r.output,
      maxTotalTokens: b.maxTotalTokens,
      maxOutputBytes: b.maxOutputBytes,
      maxArtifactBytes: b.maxArtifactBytes,
      maxToolInvocations: b.maxToolInvocations,
      usedTotalTokens: state.totalTokens,
      unknownRequests: state.unknownRequests,
      activeReservations: r.count,
      deadlineAt: new Date(state.deadlineAt).toISOString(),
      remainingMs: Math.max(0, deadlineRemaining()),
      attempts: state.attempts.slice(),
      settlementsAvailable: state.settlementsAvailable,
      usageConfidence: 'estimated',
    });
  }

  function snapshotState() {
    return {
      version: 2, budget: state.budget, startedAt: state.startedAt, deadlineAt: state.deadlineAt,
      requests: state.requests, inputTokens: state.inputTokens, outputTokens: state.outputTokens,
      totalTokens: state.totalTokens, unknownRequests: state.unknownRequests,
      attempts: state.attempts.slice(), reservations: [...state.reservations.values()],
      settled: [...state.settled], dispatchStarted: [...state.dispatchStarted],
      settlements: [...state.settlements.values()].map((x) => ({ ...x, usage: x.usage ? { ...x.usage } : null })),
      requestProviders: Object.fromEntries(state.requestProviders.entries()),
      settlementsAvailable: state.settlementsAvailable,
    };
  }

  function restore(snap) {
    if (!snap || (snap.version !== 1 && snap.version !== 2)) return false;
    state.startedAt = snap.startedAt ?? state.startedAt;
    state.deadlineAt = snap.deadlineAt ?? state.deadlineAt;
    state.requests = finiteNonNegativeInt(snap.requests, 0);
    state.inputTokens = finiteNonNegativeInt(snap.inputTokens, 0);
    state.outputTokens = finiteNonNegativeInt(snap.outputTokens, 0);
    state.totalTokens = finiteNonNegativeInt(snap.totalTokens, 0);
    state.unknownRequests = finiteNonNegativeInt(snap.unknownRequests, 0);
    state.attempts = Array.isArray(snap.attempts) ? snap.attempts.slice() : [];
    state.reservations = new Map((snap.reservations ?? []).map((r) => [r.requestId, r]));
    state.settled = new Set(snap.settled ?? []);
    state.dispatchStarted = new Set(snap.dispatchStarted ?? []);
    if (snap.version === 2) {
      state.settlements = new Map((Array.isArray(snap.settlements) ? snap.settlements : []).map((x) => [x.requestId, x]));
      state.requestProviders = new Map(Object.entries(snap.requestProviders ?? {}));
      state.settlementsAvailable = snap.settlementsAvailable !== false;
    } else {
      // 历史 v1 快照没有请求级结算证据：保留预算/状态，不伪造明细。
      state.settlements = new Map();
      state.requestProviders = new Map();
      state.settlementsAvailable = false;
    }
    return true;
  }

  function getSettlement(requestId) {
    const s = state.settlements.get(requestId);
    return s ? { ...s, usage: s.usage ? { ...s.usage } : null } : null;
  }

  return Object.freeze({ reserve, markDispatchStarted, settle, fail, status, snapshot: snapshotState, restore, getSettlement, deadlineRemaining, estimateTokensConservative });
}

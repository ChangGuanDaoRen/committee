// POC-12.8：Parent-Owned Model Evidence Collector（逐 Request ID 跨事实源对账）。
// 权威范围：
// - Usage Ledger（Model Broker/FileLedgerStore）：reserve / dispatchStarted / settled / unknown / attempts / usage；
// - Agent Session Store（agent_model_turn）：Turn / Provider / Dispatch / Settlement / Response / Action Snapshot / Engine Build；
// - Agent Event：模型派发事实的额外证据。
// 任何读取失败不可用；绝不把读取失败包装成空数组。
import crypto from 'node:crypto';
import { canonicalJson } from '../../persistence/canonical-json.mjs';

function canReadNumber(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const out = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    if (u[key] !== undefined && u[key] !== null) out[key] = Number(u[key]);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function usageEqual(a, b) {
  const x = normalizeUsage(a); const y = normalizeUsage(b);
  if (!x || !y) return x === y;
  return canonicalJson(x) === canonicalJson(y);
}

/**
 * @param {object} deps
 *   loadLedger(runId) -> { status:'ok'|'missing', snapshot } | throws
 *   listModelTurns(sessionId) -> array | throws
 *   listEvents(sessionId) -> array | throws
 *   expectedProviderId(runId) -> string|null
 */
export function createModelEvidenceCollector({ loadLedger, listModelTurns, listEvents = null, expectedProviderId = null } = {}) {
  function collect({ runId, sessionId = `session-${runId}` } = {}) {
    let ledgerStatus = 'unavailable';
    let ledgerSnapshot = null;
    try {
      if (typeof loadLedger !== 'function') throw new Error('LEDGER_COLLECTOR_UNAVAILABLE');
      const loaded = loadLedger(runId);
      if (loaded?.status === 'missing' || loaded === null) ledgerStatus = 'missing';
      else if (loaded?.status === 'ok' || loaded?.snapshot) { ledgerStatus = 'ok'; ledgerSnapshot = loaded.snapshot ?? loaded; }
      else throw new Error('LEDGER_INVALID_RESULT');
    } catch { ledgerStatus = 'unavailable'; }

    let sessionStatus = 'unavailable';
    let turns = [];
    try {
      if (typeof listModelTurns !== 'function') throw new Error('SESSION_COLLECTOR_UNAVAILABLE');
      const result = listModelTurns(sessionId);
      if (!Array.isArray(result)) throw new Error('SESSION_INVALID_RESULT');
      turns = result;
      sessionStatus = 'ok';
    } catch { sessionStatus = 'unavailable'; turns = []; }

    let dispatchedEvents = [];
    let eventsStatus = 'unavailable';
    if (typeof listEvents === 'function') {
      try {
        const evs = listEvents(sessionId);
        if (!Array.isArray(evs)) throw new Error('EVENTS_INVALID_RESULT');
        dispatchedEvents = evs.filter((e) => e.eventType === 'AgentModelRequestDispatched').map((e) => e.payload?.requestId).filter(Boolean);
        eventsStatus = 'ok';
      } catch { eventsStatus = 'unavailable'; }
    }

    const ledgerRequests = new Map();
    if (ledgerSnapshot) {
      const attempts = new Map();
      for (const a of ledgerSnapshot.attempts ?? []) {
        if (!attempts.has(a.requestId)) attempts.set(a.requestId, []);
        attempts.get(a.requestId).push(a);
      }
      const settled = new Set(ledgerSnapshot.settled ?? []);
      const dispatchStarted = new Set(ledgerSnapshot.dispatchStarted ?? []);
      const reservations = new Map((ledgerSnapshot.reservations ?? []).map((r) => [r.requestId, r]));
      const ids = new Set([
        ...attempts.keys(), ...settled, ...dispatchStarted, ...reservations.keys(),
      ]);
      for (const requestId of ids) {
        const atts = attempts.get(requestId) ?? [];
        const attemptOutcome = atts.at(-1)?.outcome ?? null;
        const reservation = reservations.get(requestId) ?? null;
        const state = (attemptOutcome === 'unknown' || attemptOutcome === 'failed')
          ? attemptOutcome
          : (settled.has(requestId) ? 'settled' : (dispatchStarted.has(requestId) ? 'dispatch_started' : 'reserved'));
        ledgerRequests.set(requestId, {
          requestId, state, attemptOutcome,
          dispatchStarted: dispatchStarted.has(requestId),
          settled: settled.has(requestId),
          attempts: atts.length,
          reservation,
          unknown: attemptOutcome === 'unknown',
        });
      }
    }
    const turnRequests = new Map(turns.map((t) => [t.requestId, t]));

    const expectedProvider = typeof expectedProviderId === 'function' ? expectedProviderId(runId) : expectedProviderId;
    const conflicts = [];
    const records = [];
    const allIds = [...new Set([...ledgerRequests.keys(), ...turnRequests.keys(), ...dispatchedEvents])].sort();
    for (const requestId of allIds) {
      const ledger = ledgerRequests.get(requestId) ?? null;
      const turn = turnRequests.get(requestId) ?? null;
      const dispatchedInEvents = dispatchedEvents.includes(requestId);
      const flags = [];
      if (ledger && !turn) flags.push('LEDGER_WITHOUT_MODEL_TURN');
      if (!ledger && turn) flags.push('MODEL_TURN_WITHOUT_LEDGER');
      if (turn && eventsStatus === 'ok' && !dispatchedInEvents && turn.state !== 'prepared') flags.push('MODEL_TURN_WITHOUT_DISPATCH_EVENT');
      if (ledger && turn) {
        const ledgerSettled = ledger.state === 'settled';
        const ledgerUnknown = ledger.state === 'unknown';
        const turnSettled = turn.state === 'settled';
        const turnUnknown = turn.state === 'outcome_unknown';
        if (ledgerSettled && turnUnknown) flags.push('LEDGER_SETTLED_TURN_UNKNOWN');
        if (ledgerUnknown && turnSettled) flags.push('LEDGER_UNKNOWN_TURN_SETTLED');
        if (ledger.state === 'failed' && !['failed', 'outcome_unknown', 'settled'].includes(turn.state)) flags.push('LEDGER_FAILED_TURN_INCONSISTENT');
        if (ledger.dispatchStarted && ['prepared'].includes(turn.state)) flags.push('LEDGER_DISPATCHED_TURN_NOT_DISPATCHED');
        if (ledgerSettled && turn.state === 'dispatch_started') flags.push('LEDGER_SETTLED_TURN_DISPATCH_STARTED');
        // 结算 usage 与 Ledger 累计/预留对账；仅在 Ledger 有可核验的数量事实时比较。
        const ledgerInputTokens = ledgerSnapshot?.inputTokens ?? null;
        const ledgerOutputTokens = ledgerSnapshot?.outputTokens ?? null;
        if (ledgerSettled && turnSettled && Number.isFinite(ledgerInputTokens) && Number.isFinite(ledgerOutputTokens)
          && ledgerRequests.size === 1 && turn.usage
          && (Number(turn.usage.inputTokens ?? NaN) !== ledgerInputTokens
            || Number(turn.usage.outputTokens ?? NaN) !== ledgerOutputTokens)) {
          flags.push('USAGE_MISMATCH');
        }
        if (expectedProvider && turn.providerId && turn.providerId !== expectedProvider) flags.push('PROVIDER_MISMATCH');
      }
      if (expectedProvider && turn && !turn.providerId && !flags.includes('PROVIDER_UNVERIFIABLE')) flags.push('PROVIDER_UNVERIFIABLE');
      for (const f of flags) conflicts.push({ requestId, flag: f });
      records.push({
        requestId, runId, sessionId: turn?.sessionId ?? sessionId,
        turn: turn?.turn ?? null,
        providerId: turn?.providerId ?? expectedProvider ?? null,
        providerVerified: Boolean(expectedProvider && turn?.providerId === expectedProvider),
        ledgerState: ledger?.state ?? null,
        ledgerDispatchStarted: ledger?.dispatchStarted ?? null,
        ledgerSettled: ledger?.settled ?? null,
        ledgerUnknown: ledger?.unknown ?? null,
        ledgerAttempts: ledger?.attempts ?? null,
        ledgerReservation: ledger?.reservation ?? null,
        turnState: turn?.state ?? null,
        providerResultState: turn?.providerResultState ?? null,
        usage: turn?.usage ?? null,
        responseRef: turn?.responseRef ?? null,
        responseHash: turn?.responseHash ?? null,
        actionSnapshotId: turn?.actionSnapshotId ?? null,
        actionHash: turn?.actionHash ?? null,
        engineBuildHash: turn?.engineBuildHash ?? null,
        dispatchedInEvents,
        flags,
        consistent: flags.length === 0,
      });
    }

    const reconcileFailure = ledgerStatus === 'unavailable' || sessionStatus === 'unavailable';
    let status = 'consistent';
    if (reconcileFailure) status = 'unavailable';
    else if (conflicts.length > 0) status = 'conflict';
    else if (ledgerStatus === 'missing' && records.length === 0) status = 'no_requests';

    return {
      status,
      runId,
      sessionId,
      ledgerStatus,
      sessionStatus,
      eventsStatus,
      expectedProviderId: expectedProvider ?? null,
      ledgerRequestCount: ledgerRequests.size,
      modelTurnCount: turnRequests.size,
      conflicts,
      records,
      available: ledgerStatus !== 'unavailable' && sessionStatus !== 'unavailable',
      consistent: status === 'consistent' || status === 'no_requests',
    };
  }
  return { collect };
}

export { usageEqual, normalizeUsage };

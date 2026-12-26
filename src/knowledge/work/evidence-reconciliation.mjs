// POC-12.9：Parent-Owned Model Evidence Collector（三事实源逐 Request ID 对账，fail-closed）。
// 权威范围：
// - Usage Ledger（Model Broker / FileLedgerStore）：reserve / dispatchStarted / settled / unknown /
//   attempts / 请求级结算证据（v2 settlements，含 usage 与 usageSource）与 requestProviders；
// - Agent Session Store（agent_model_turn）：Turn / Provider / Dispatch / Settlement / Response /
//   Action Snapshot / Engine Build；
// - Agent Event：AgentModelRequestDispatched 派发事实。
// 任何必需事实源不可读取都不得返回 consistent/available；读取失败绝不包装成空数组。
import crypto from 'node:crypto';
import { canonicalJson } from '../../persistence/canonical-json.mjs';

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

function validUsage(u) {
  if (!u || typeof u !== 'object') return false;
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    const v = u[key];
    if (!Number.isInteger(v) || v < 0) return false;
  }
  return true;
}

/**
 * @param {object} deps
 *   loadLedger(runId) -> { status:'ok'|'missing', snapshot } | snapshot | throws
 *   listModelTurns(sessionId) -> array | throws
 *   listEvents(sessionId) -> array | throws
 *   expectedProviderId(runId, requestId) -> string|null  （Parent 在 Broker 派发时绑定）
 */
export function createModelEvidenceCollector({ loadLedger, listModelTurns, listEvents = null, expectedProviderId = null } = {}) {
  function collect({ runId, sessionId = `session-${runId}` } = {}) {
    // ---- 1) Usage Ledger ----
    let ledgerStatus = 'unavailable';
    let ledgerSnapshot = null;
    try {
      if (typeof loadLedger !== 'function') throw new Error('LEDGER_COLLECTOR_UNAVAILABLE');
      const loaded = loadLedger(runId);
      if (loaded?.status === 'missing' || loaded === null || loaded === undefined) ledgerStatus = 'missing';
      else if (loaded?.status === 'ok' || loaded?.snapshot) { ledgerStatus = 'ok'; ledgerSnapshot = loaded.snapshot ?? loaded; }
      else if (loaded?.status === 'unavailable' || loaded?.status === 'corrupt' || loaded?.status === 'read_failed') {
        ledgerStatus = 'unavailable';
      } else if (typeof loaded === 'object' && loaded.version) { ledgerStatus = 'ok'; ledgerSnapshot = loaded; }
      else throw new Error('LEDGER_INVALID_RESULT');
    } catch { ledgerStatus = 'unavailable'; ledgerSnapshot = null; }

    // ---- 2) Agent Session Store（Model Turn）----
    let sessionStatus = 'unavailable';
    let turns = [];
    try {
      if (typeof listModelTurns !== 'function') throw new Error('SESSION_COLLECTOR_UNAVAILABLE');
      const result = listModelTurns(sessionId);
      if (!Array.isArray(result)) throw new Error('SESSION_INVALID_RESULT');
      turns = result;
      sessionStatus = 'ok';
    } catch { sessionStatus = 'unavailable'; turns = []; }

    // ---- 3) Agent Event（必需事实源）----
    let eventsStatus = 'unavailable';
    const eventRequestIds = new Set();
    const eventIssues = [];
    if (typeof listEvents === 'function') {
      try {
        const evs = listEvents(sessionId);
        if (!Array.isArray(evs)) throw new Error('EVENTS_INVALID_RESULT');
        eventsStatus = 'ok';
        for (const e of evs) {
          if (!e || e.eventType !== 'AgentModelRequestDispatched') continue;
          const rid = e.payload?.requestId;
          if (typeof rid !== 'string' || rid.trim() === '') {
            eventIssues.push({ requestId: null, flag: 'EVENT_INVALID_REQUEST_ID' });
            continue;
          }
          if (eventRequestIds.has(rid)) eventIssues.push({ requestId: rid, flag: 'EVENT_DUPLICATE_REQUEST_ID' });
          eventRequestIds.add(rid);
        }
      } catch { eventsStatus = 'unavailable'; eventRequestIds.clear(); }
    }

    // ---- 4) 解析 Ledger 请求与请求级结算证据 ----
    const ledgerRequests = new Map();
    const settlementsAvailable = ledgerStatus === 'ok'
      && Number(ledgerSnapshot?.version) >= 2 && Array.isArray(ledgerSnapshot?.settlements);
    const settlementMap = new Map();
    const providerMap = new Map();
    if (ledgerStatus === 'ok' && ledgerSnapshot) {
      if (settlementsAvailable) {
        for (const s of ledgerSnapshot.settlements) {
          if (s && typeof s.requestId === 'string') settlementMap.set(s.requestId, s);
          if (s?.providerId) providerMap.set(s.requestId, s.providerId);
        }
      }
      for (const [rid, pid] of Object.entries(ledgerSnapshot.requestProviders ?? {})) {
        if (typeof rid === 'string' && typeof pid === 'string' && pid) providerMap.set(rid, pid);
      }
      const attempts = new Map();
      for (const a of ledgerSnapshot.attempts ?? []) {
        if (!attempts.has(a.requestId)) attempts.set(a.requestId, []);
        attempts.get(a.requestId).push(a);
      }
      const settled = new Set(ledgerSnapshot.settled ?? []);
      const dispatchStarted = new Set(ledgerSnapshot.dispatchStarted ?? []);
      const reservations = new Map((ledgerSnapshot.reservations ?? []).map((r) => [r.requestId, r]));
      const ids = new Set([
        ...attempts.keys(), ...settled, ...dispatchStarted, ...reservations.keys(), ...settlementMap.keys(),
      ]);
      for (const requestId of ids) {
        const atts = attempts.get(requestId) ?? [];
        const attemptOutcome = atts.at(-1)?.outcome ?? null;
        const reservation = reservations.get(requestId) ?? null;
        const settlement = settlementMap.get(requestId) ?? null;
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
          settlement,
          providerId: providerMap.get(requestId) ?? atts.at(-1)?.providerId ?? settlement?.providerId ?? null,
        });
      }
    }
    const turnRequests = new Map(turns.map((t) => [t.requestId, t]));

    const expectedFor = (requestId) => {
      if (typeof expectedProviderId === 'function') {
        try {
          const v = expectedProviderId(runId, requestId);
          return typeof v === 'string' && v ? v : null;
        } catch { return null; }
      }
      return typeof expectedProviderId === 'string' && expectedProviderId ? expectedProviderId : null;
    };

    const conflicts = [...eventIssues];
    const records = [];
    const allIds = [...new Set([...ledgerRequests.keys(), ...turnRequests.keys(), ...eventRequestIds])].sort();
    for (const requestId of allIds) {
      const ledger = ledgerRequests.get(requestId) ?? null;
      const turn = turnRequests.get(requestId) ?? null;
      const dispatchedInEvents = eventRequestIds.has(requestId);
      const flags = [];
      if (ledger && !turn) flags.push('LEDGER_WITHOUT_MODEL_TURN');
      if (!ledger && turn) flags.push('MODEL_TURN_WITHOUT_LEDGER');
      if (!ledger && !turn && dispatchedInEvents) flags.push('EVENT_WITHOUT_LEDGER_OR_MODEL_TURN');
      if (turn && eventsStatus === 'ok' && !dispatchedInEvents && turn.state !== 'prepared') flags.push('MODEL_TURN_WITHOUT_DISPATCH_EVENT');

      // ---- Provider 身份：Parent 绑定 + Ledger 记录 + Model Turn 三方核对 ----
      const parentProvider = expectedFor(requestId);
      const ledgerProvider = ledger?.providerId ?? null;
      const turnProvider = turn?.providerId ?? null;
      const authorities = [parentProvider, ledgerProvider].filter(Boolean);
      const uniqueAuthorities = [...new Set(authorities)];
      if (uniqueAuthorities.length > 1) flags.push('PROVIDER_MISMATCH');
      const authorityProvider = uniqueAuthorities[0] ?? null;
      if (authorityProvider === null) {
        if (ledger || turn || dispatchedInEvents) flags.push('PROVIDER_UNVERIFIABLE');
      } else if (turn && !turnProvider) {
        flags.push('PROVIDER_UNVERIFIABLE');
      } else if (turnProvider && turnProvider !== authorityProvider) {
        flags.push('PROVIDER_MISMATCH');
      }
      const providerId = authorityProvider ?? turnProvider ?? null;
      const providerVerified = authorityProvider !== null && uniqueAuthorities.length <= 1
        && (turnProvider === null || turnProvider === authorityProvider)
        && (turn !== null);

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
        if (turnSettled && !ledgerSettled && !ledgerUnknown) flags.push('LEDGER_UNSETTLED_TURN_SETTLED');

        // ---- 请求级 Usage 对账 ----
        if (ledgerSettled || ledgerUnknown) {
          if (!settlementsAvailable) {
            flags.push('HISTORICAL_USAGE_UNAVAILABLE');
          } else if (!ledger.settlement) {
            flags.push('USAGE_SETTLEMENT_MISSING');
          } else {
            const st = ledger.settlement;
            if (st.outcome !== ledger.state) flags.push('USAGE_SETTLEMENT_STATE_MISMATCH');
            if (st.outcome === 'settled') {
              if (!validUsage(st.usage)) flags.push('USAGE_SETTLEMENT_INVALID');
              if (!['provider_reported', 'estimated'].includes(st.usageSource)) flags.push('USAGE_SOURCE_INVALID');
              if (turnSettled) {
                if (!turn.usage) flags.push('USAGE_MISMATCH');
                else if (!usageEqual(turn.usage, st.usage)) flags.push('USAGE_MISMATCH');
              } else if (turn.usage && !usageEqual(turn.usage, st.usage)) {
                flags.push('USAGE_MISMATCH');
              }
            }
          }
        }
      }

      for (const f of flags) conflicts.push({ requestId, flag: f });
      records.push({
        requestId, runId, sessionId: turn?.sessionId ?? sessionId,
        turn: turn?.turn ?? null,
        providerId,
        parentProviderId: parentProvider,
        ledgerProviderId: ledgerProvider,
        providerVerified,
        ledgerState: ledger?.state ?? null,
        ledgerDispatchStarted: ledger?.dispatchStarted ?? null,
        ledgerSettled: ledger?.settled ?? null,
        ledgerUnknown: ledger?.unknown ?? null,
        ledgerAttempts: ledger?.attempts ?? null,
        ledgerReservation: ledger?.reservation ?? null,
        ledgerSettlement: ledger?.settlement ?? null,
        ledgerUsage: ledger?.settlement?.usage ?? null,
        ledgerUsageSource: ledger?.settlement?.usageSource ?? null,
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

    // ---- 5) Run 级累计 Usage 与请求级结算记录对账 ----
    if (ledgerStatus === 'ok' && ledgerSnapshot && settlementsAvailable) {
      let sumIn = 0; let sumOut = 0; let sumTotal = 0; let malformed = false;
      for (const s of ledgerSnapshot.settlements) {
        if (!s || typeof s !== 'object') { malformed = true; continue; }
        if (s.outcome === 'settled' || s.outcome === 'unknown') {
          if (!validUsage(s.usage)) { malformed = true; continue; }
          sumIn += s.usage.inputTokens; sumOut += s.usage.outputTokens; sumTotal += s.usage.totalTokens;
        }
      }
      const runIn = ledgerSnapshot.inputTokens; const runOut = ledgerSnapshot.outputTokens; const runTotal = ledgerSnapshot.totalTokens;
      if (malformed) conflicts.push({ requestId: null, flag: 'USAGE_SETTLEMENT_INVALID' });
      else if (Number.isFinite(runIn) && Number.isFinite(runOut) && Number.isFinite(runTotal)
        && (runIn !== sumIn || runOut !== sumOut || runTotal !== sumTotal)) {
        conflicts.push({ requestId: null, flag: 'LEDGER_TOTAL_USAGE_MISMATCH' });
      }
    }

    // ---- 6) 状态判定（任何必需事实源不可用都不得 consistent/available）----
    const unavailableSources = [];
    if (ledgerStatus === 'unavailable') unavailableSources.push('ledger');
    if (sessionStatus === 'unavailable') unavailableSources.push('session');
    if (eventsStatus === 'unavailable') unavailableSources.push('events');
    const reconcileFailure = unavailableSources.length > 0;
    let status = 'consistent';
    if (reconcileFailure) status = 'unavailable';
    else if (conflicts.length > 0) status = 'conflict';
    else if (records.length === 0) status = 'no_requests';

    return {
      status,
      runId,
      sessionId,
      ledgerStatus,
      sessionStatus,
      eventsStatus,
      ledgerVersion: ledgerSnapshot?.version ?? null,
      settlementsAvailable,
      unavailableSources,
      ledgerRequestCount: ledgerRequests.size,
      modelTurnCount: turnRequests.size,
      eventRequestCount: eventRequestIds.size,
      conflicts,
      records,
      available: !reconcileFailure,
      consistent: status === 'consistent' || status === 'no_requests',
    };
  }
  return { collect };
}

export { usageEqual, normalizeUsage };

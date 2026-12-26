// Host Model Broker（POC-12.1）。
//
// Agent Worker 永不直接访问模型网络，只通过 stdio Bridge 发 model_request。
// POC-12.1 的修复：
//   - 每 Run 的 Usage Ledger：先预留、再派发、后结算（并发安全，requestId 幂等）。
//   - Run Deadline 从 Run.createdAt 计算，不再从第一次模型调用开始。
//   - Provider Attempt / Unknown 持久化到 Ledger snapshot（可注入持久层）。
//   - AbortSignal 贯穿 Broker → Provider；超时/取消不会留下真实 HTTP 请求。
//   - Provider usage 严格验证（有限、非负、整数、上限），不可信时标 estimated。
//   - Token 估算使用 UTF-8 字节 / 3，不再统一字符 / 4。
import { ModelError, MODEL_ERROR } from './model-errors.mjs';
import { createUsageLedger, estimateTokensConservative } from './usage-ledger.mjs';

export const MODEL_BROKER_VERSION = 'poc-12-1-model-broker-v2';

export const DEFAULT_RUN_BUDGET = Object.freeze({
  maxModelRequests: 8,
  maxInputTokens: 16000,
  maxOutputTokens: 8000,
  maxTotalTokens: 24000,
  maxWallClockMs: 120000,
  maxOutputBytes: 1024 * 1024,
  maxArtifactBytes: 8 * 1024 * 1024,
  maxToolInvocations: 32,
  maxConcurrentRuns: 1,
});

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_MESSAGES = 100;
const FORBIDDEN_REQUEST_KEYS = Object.freeze([
  'baseURL', 'baseUrl', 'url', 'endpoint', 'headers', 'header',
  'apiKey', 'api_key', 'authorization', 'token', 'proxy', 'httpProxy',
  'hostname', 'port', 'path', 'dns', 'tls', 'credential', 'credentials',
]);

function validateProviderUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    const value = raw[key];
    if (!Number.isInteger(value) || value < 0 || value > 10_000_000) return null;
    out[key] = value;
  }
  if (out.totalTokens < out.inputTokens + out.outputTokens) return null;
  return out;
}

export function createModelBroker({
  registry,
  getRun,
  mode = 'test_only',
  allowedProviderIds = null,
  defaultBudget = {},
  now = () => Date.now(),
  loadLedger = null,
  saveLedger = null,
  onRequestProvider = null,
} = {}) {
  if (!registry || typeof registry.resolve !== 'function') {
    throw new ModelError('Model Broker 需要 Provider Registry', { code: MODEL_ERROR.REQUEST_INVALID });
  }
  if (typeof getRun !== 'function') {
    throw new ModelError('Model Broker 需要 getRun(runId)', { code: MODEL_ERROR.REQUEST_INVALID });
  }
  const allowed = allowedProviderIds ? new Set(allowedProviderIds) : null;
  const ledgers = new Map();

  function ledgerOf(runId, override, run = null) {
    const existing = ledgers.get(runId);
    if (existing) return existing;
    const budget = Object.freeze({ ...DEFAULT_RUN_BUDGET, ...defaultBudget, ...(override ?? {}) });
    const createdAt = Number.isFinite(Date.parse(run?.createdAt ?? '')) ? Date.parse(run.createdAt) : now();
    const loaded = typeof loadLedger === 'function' ? loadLedger(runId) : null;
    const persisted = loaded?.status ? loaded.snapshot : loaded;
    if (loaded?.status === 'corrupt' || loaded?.status === 'read_failed') {
      throw new ModelError('Model Usage Ledger 不可用', { code: 'LEDGER_CORRUPT', details: { runId } });
    }
    const ledger = createUsageLedger({
      budget,
      startedAt: createdAt,
      deadlineAt: createdAt + Number(budget.maxWallClockMs ?? 120000),
      now,
      snapshot: persisted,
    });
    // 重启恢复：已 dispatch_started 但未结算的请求必须保守转 UNKNOWN，禁止自动重发
    if (persisted?.reservations?.length) {
      const started = new Set(persisted.dispatchStarted ?? []);
      for (const r of persisted.reservations) {
        if (started.has(r.requestId)) {
          try { ledger.fail(r.requestId, { unknown: true, reason: 'restart_pending_dispatch' }); } catch { /* already settled */ }
        }
      }
    }
    ledgers.set(runId, ledger);
    return ledger;
  }

  function persist(runId, ledger) {
    if (typeof saveLedger !== 'function') return;
    try { saveLedger(runId, ledger.snapshot()); } catch (error) {
      throw new ModelError('Model Usage Ledger 持久化失败', {
        code: 'LEDGER_PERSIST_FAILED', details: { runId, cause: String(error?.message ?? error).slice(0, 200) },
      });
    }
  }

  function validateRequest(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ModelError('model_request 必须是对象', { code: MODEL_ERROR.REQUEST_INVALID });
    }
    for (const key of FORBIDDEN_REQUEST_KEYS) {
      if (key in payload) {
        throw new ModelError(`model_request 不允许字段 ${key}（端点/凭据由宿主决定）`, {
          code: MODEL_ERROR.ENDPOINT_FORBIDDEN, details: { key },
        });
      }
    }
    const providerId = payload.providerId;
    if (typeof providerId !== 'string' || providerId === '') {
      throw new ModelError('model_request.providerId 必填', { code: MODEL_ERROR.REQUEST_INVALID });
    }
    if (allowed && !allowed.has(providerId)) {
      throw new ModelError(`Provider ${providerId} 不在当前 Adapter 的允许列表中`, {
        code: MODEL_ERROR.PROVIDER_NOT_ALLOWED, details: { providerId },
      });
    }
    if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
      throw new ModelError('model_request.messages 必须是非空数组', { code: MODEL_ERROR.REQUEST_INVALID });
    }
    if (payload.messages.length > MAX_MESSAGES) {
      throw new ModelError(`消息数量超过上限 ${MAX_MESSAGES}`, { code: MODEL_ERROR.REQUEST_INVALID });
    }
    for (const message of payload.messages) {
      if (!message || typeof message !== 'object' || typeof message.role !== 'string' || typeof message.content !== 'string') {
        throw new ModelError('每条消息必须包含字符串 role / content', { code: MODEL_ERROR.REQUEST_INVALID });
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (bytes > MAX_REQUEST_BYTES) {
      throw new ModelError(`model_request 超过大小上限 ${MAX_REQUEST_BYTES} 字节`, {
        code: MODEL_ERROR.REQUEST_INVALID, details: { bytes },
      });
    }
    const maxOutputTokens = payload.maxOutputTokens ?? 512;
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens <= 0 || maxOutputTokens > 8192) {
      throw new ModelError('maxOutputTokens 必须是 1-8192 的整数', { code: MODEL_ERROR.REQUEST_INVALID });
    }
    return { providerId, messages: payload.messages, maxOutputTokens, model: payload.model ?? null };
  }

  async function executeRequest({ runId, payload, budget, signal = null } = {}) {
    const run = getRun(runId);
    if (!run) return { ok: false, errorCode: MODEL_ERROR.RUN_NOT_ACTIVE, message: `Run 不存在：${runId}` };
    if (!['requested', 'queued', 'dispatching', 'accepted', 'running', 'waiting'].includes(run.status)) {
      return { ok: false, errorCode: MODEL_ERROR.RUN_NOT_ACTIVE, message: `Run 当前状态不允许模型请求：${run.status}` };
    }
    let request;
    try { request = validateRequest(payload); } catch (error) {
      return { ok: false, errorCode: error.code ?? MODEL_ERROR.REQUEST_INVALID, message: error.message };
    }

    let ledger;
    try { ledger = ledgerOf(runId, budget, run); } catch (error) {
      return { ok: false, errorCode: error.code ?? 'LEDGER_UNAVAILABLE', message: String(error?.message ?? error) };
    }
    const requestId = typeof payload?.requestId === 'string' && payload.requestId
      ? payload.requestId : `mreq-${now()}-${Math.random().toString(16).slice(2, 10)}`;
    const inputTokens = request.messages.reduce((sum, m) => sum + estimateTokensConservative(m.content), 0);
    let reservation;
    try {
      reservation = ledger.reserve({ requestId, inputTokens, maxOutputTokens: request.maxOutputTokens });
    } catch (error) {
      return { ok: false, errorCode: error.code ?? MODEL_ERROR.BUDGET_EXCEEDED, message: error.message,
        budget: ledger.status() };
    }
    try { persist(runId, ledger); } catch (error) {
      try { ledger.fail(requestId, { unknown: false, reason: 'ledger_persist_failed' }); } catch { /* ignore */ }
      return { ok: false, errorCode: error.code ?? 'LEDGER_PERSIST_FAILED', message: error.message, budget: ledger.status() };
    }
    try {
      ledger.markDispatchStarted(requestId, { providerId: request.providerId });
      persist(runId, ledger);
      if (typeof onRequestProvider === 'function') onRequestProvider({ runId, requestId, providerId: request.providerId });
    } catch (error) {
      try { ledger.fail(requestId, { unknown: false, reason: 'dispatch_persist_failed', providerId: request.providerId }); } catch { /* ignore */ }
      return { ok: false, errorCode: error.code ?? 'LEDGER_PERSIST_FAILED', message: error.message, budget: ledger.status() };
    }

    let providerRecord;
    try { providerRecord = registry.resolve(request.providerId); } catch (error) {
      ledger.fail(requestId, { unknown: false, reason: 'provider_resolve_failed', providerId: request.providerId });
      persist(runId, ledger);
      return { ok: false, errorCode: error.code ?? MODEL_ERROR.PROVIDER_NOT_FOUND, message: error.message,
        budget: ledger.status() };
    }

    const timeoutMs = Math.max(1, Math.min(30000, ledger.deadlineRemaining()));
    const controller = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(new Error('MODEL_TIMEOUT')); }, timeoutMs);
    timer.unref?.();
    const onCallerAbort = () => { abortedByCaller = true; controller.abort(signal.reason ?? new Error('RUN_CANCELLED')); };
    if (signal) {
      if (signal.aborted) onCallerAbort();
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let response;
    try {
      const generatePromise = providerRecord.provider.generate({
        messages: request.messages,
        maxOutputTokens: request.maxOutputTokens,
        model: request.model ?? undefined,
        signal: controller.signal,
      });
      const abortPromise = new Promise((_, reject) => {
        const onAbort = () => reject(new ModelError('模型请求已取消/超时', {
          code: timedOut ? MODEL_ERROR.TIMEOUT : 'RUN_CANCELLED',
        }));
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      response = await Promise.race([generatePromise, abortPromise]);
    } catch (error) {
      const aborted = controller.signal.aborted;
      const unknown = aborted || error?.code === MODEL_ERROR.TIMEOUT
        || error?.code === MODEL_ERROR.PROVIDER_ERROR || error?.code === MODEL_ERROR.OUTCOME_UNKNOWN;
      ledger.fail(requestId, { unknown, reason: aborted ? 'aborted' : String(error?.code ?? 'provider_error'), providerId: request.providerId });
      persist(runId, ledger);
      return {
        ok: false,
        errorCode: timedOut ? MODEL_ERROR.TIMEOUT : (abortedByCaller ? 'RUN_CANCELLED' : (error.code ?? MODEL_ERROR.PROVIDER_ERROR)),
        message: String(error?.message ?? error).slice(0, 300),
        outcomeUnknown: unknown,
        budget: ledger.status(),
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener?.('abort', onCallerAbort);
    }

    const text = String(response?.text ?? '');
    const outputBytes = Buffer.byteLength(text, 'utf8');
    if (outputBytes > (ledger.status().maxOutputBytes ?? Infinity)) {
      ledger.fail(requestId, { unknown: true, reason: 'response_too_large', providerId: request.providerId });
      persist(runId, ledger);
      return { ok: false, errorCode: MODEL_ERROR.RESPONSE_TOO_LARGE, message: '模型输出超过上限',
        outcomeUnknown: true, budget: ledger.status() };
    }
    const reported = validateProviderUsage(response?.usage);
    const fallback = { inputTokens, outputTokens: estimateTokensConservative(text) };
    const usage = reported ?? { ...fallback, totalTokens: fallback.inputTokens + fallback.outputTokens };
    ledger.settle(requestId, usage, {
      providerId: request.providerId,
      usageSource: reported ? 'provider_reported' : 'estimated',
    });
    try { persist(runId, ledger); } catch (error) {
      return { ok: false, errorCode: 'LEDGER_SETTLE_FAILED', message: error.message,
        outcomeUnknown: true, response: null, budget: ledger.status() };
    }
    return {
      ok: true,
      response: {
        text,
        model: response?.model ?? null,
        finishReason: response?.finishReason ?? 'stop',
        usage,
        usageConfidence: reported ? 'provider_reported' : 'estimated',
        providerRequestId: response?.providerRequestId ?? null,
        latencyMs: response?.latencyMs ?? null,
        providerId: request.providerId,
      },
      budget: ledger.status(),
    };
  }

  const inFlight = new Map();
  const completed = new Map();

  async function handleRequest(args = {}) {
    const supplied = args?.payload?.requestId;
    const key = supplied ? `${args.runId}::${supplied}` : null;
    if (key) {
      if (inFlight.has(key)) return inFlight.get(key);
      if (completed.has(key)) return completed.get(key);
    }
    const promise = executeRequest(args);
    if (!key) return promise;
    inFlight.set(key, promise);
    try {
      const result = await promise;
      completed.set(key, result);
      return result;
    } finally {
      inFlight.delete(key);
    }
  }

  function getBudgetStatus(runId) {
    return ledgers.get(runId)?.status() ?? null;
  }
  function getUsageLedger(runId) { return ledgers.get(runId) ?? null; }
  function releaseRun(runId) {
    ledgers.delete(runId);
    for (const key of [...completed.keys()]) if (key.startsWith(`${runId}::`)) completed.delete(key);
  }
  function snapshotLedger(runId) { return ledgers.get(runId)?.snapshot() ?? null; }
  /** 从持久层读取 Run 的 Usage Ledger 快照（不派发模型请求）；损坏/读取失败抛出。 */
  function loadSnapshot(runId) {
    if (typeof loadLedger !== 'function') return null;
    const loaded = loadLedger(runId);
    if (!loaded || loaded.status === 'missing') return null;
    if (loaded.status === 'corrupt' || loaded.status === 'read_failed') {
      throw new ModelError('Model Usage Ledger 不可读', { code: 'LEDGER_CORRUPT', details: { runId } });
    }
    return loaded.status === 'ok' ? loaded.snapshot : loaded;
  }

  return Object.freeze({ handleRequest, getBudgetStatus, getUsageLedger, releaseRun, snapshotLedger, loadSnapshot, DEFAULT_RUN_BUDGET });
}

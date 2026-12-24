// Host Model Broker（POC-12）。
//
// Agent Worker 永远不直接访问模型网络；它通过 stdio Bridge 发 model_request，
// 由宿主可信进程校验 Run / Provider / 预算后调用 Provider。
//
// 安全要点：
//   - Worker 不能指定 baseURL / endpoint / header / apiKey / proxy。
//   - 只允许已注册、已启用、且属于当前 Adapter 配置的 Provider。
//   - 请求体/响应体大小、请求数、Token、墙钟时间全部有上限。
//   - 凭据只留在 Provider 实例内部，不进入 Broker 返回值与日志。

import { ModelError, MODEL_ERROR } from './model-errors.mjs';

export const MODEL_BROKER_VERSION = 'poc-12-model-broker-v1';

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
]);

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

function normalizeBudget(input) {
  return Object.freeze({ ...DEFAULT_RUN_BUDGET, ...(input ?? {}) });
}

export function createModelBroker({
  registry,
  getRun,
  mode = 'test_only',
  allowedProviderIds = null,
  defaultBudget = {},
  now = () => Date.now(),
} = {}) {
  if (!registry || typeof registry.resolve !== 'function') {
    throw new ModelError('Model Broker 需要 Provider Registry', { code: MODEL_ERROR.REQUEST_INVALID });
  }
  if (typeof getRun !== 'function') {
    throw new ModelError('Model Broker 需要 getRun(runId)', { code: MODEL_ERROR.REQUEST_INVALID });
  }
  const allowed = allowedProviderIds ? new Set(allowedProviderIds) : null;
  const usage = new Map();

  function budgetOf(runId, override) {
    const existing = usage.get(runId);
    if (existing) return existing;
    const record = {
      budget: normalizeBudget({ ...defaultBudget, ...(override ?? {}) }),
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      startedAt: now(),
      closed: false,
    };
    usage.set(runId, record);
    return record;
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

  async function handleRequest({ runId, payload, budget } = {}) {
    const run = getRun(runId);
    if (!run) {
      return { ok: false, errorCode: MODEL_ERROR.RUN_NOT_ACTIVE, message: `Run 不存在：${runId}` };
    }
    if (!['requested', 'queued', 'dispatching', 'accepted', 'running', 'waiting'].includes(run.status)) {
      return { ok: false, errorCode: MODEL_ERROR.RUN_NOT_ACTIVE, message: `Run 当前状态不允许模型请求：${run.status}` };
    }
    let request;
    try {
      request = validateRequest(payload);
    } catch (error) {
      return { ok: false, errorCode: error.code ?? MODEL_ERROR.REQUEST_INVALID, message: error.message };
    }

    const record = budgetOf(runId, budget);
    const b = record.budget;
    if (record.requests + 1 > b.maxModelRequests) {
      return { ok: false, errorCode: MODEL_ERROR.BUDGET_EXCEEDED, message: `模型请求数超过预算 ${b.maxModelRequests}` };
    }
    const inputTokens = request.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
    if (record.inputTokens + inputTokens > b.maxInputTokens) {
      return { ok: false, errorCode: MODEL_ERROR.BUDGET_EXCEEDED, message: `输入 Token 超过预算 ${b.maxInputTokens}` };
    }
    if (record.outputTokens + request.maxOutputTokens > b.maxOutputTokens) {
      return { ok: false, errorCode: MODEL_ERROR.BUDGET_EXCEEDED, message: `输出 Token 超过预算 ${b.maxOutputTokens}` };
    }
    if (record.totalTokens + inputTokens + request.maxOutputTokens > b.maxTotalTokens) {
      return { ok: false, errorCode: MODEL_ERROR.BUDGET_EXCEEDED, message: `总 Token 超过预算 ${b.maxTotalTokens}` };
    }
    if (now() - record.startedAt > b.maxWallClockMs) {
      return { ok: false, errorCode: MODEL_ERROR.BUDGET_EXCEEDED, message: `模型调用墙钟超过预算 ${b.maxWallClockMs}ms` };
    }

    let providerRecord;
    try {
      providerRecord = registry.resolve(request.providerId);
    } catch (error) {
      return { ok: false, errorCode: error.code ?? MODEL_ERROR.PROVIDER_NOT_FOUND, message: error.message };
    }

    const timeoutMs = Math.min(30000, Math.max(1000, b.maxWallClockMs - (now() - record.startedAt)));
    let response;
    try {
      response = await Promise.race([
        providerRecord.provider.generate({
          messages: request.messages,
          maxOutputTokens: request.maxOutputTokens,
          model: request.model ?? undefined,
        }),
        new Promise((_, reject) => setTimeout(() => reject(new ModelError('模型调用超时', { code: MODEL_ERROR.TIMEOUT })), timeoutMs).unref?.()),
      ]);
    } catch (error) {
      return { ok: false, errorCode: error.code ?? MODEL_ERROR.PROVIDER_ERROR, message: String(error?.message ?? error).slice(0, 300) };
    }

    const text = String(response?.text ?? '');
    const outputBytes = Buffer.byteLength(text, 'utf8');
    if (outputBytes > b.maxOutputBytes) {
      return { ok: false, errorCode: MODEL_ERROR.RESPONSE_TOO_LARGE, message: `模型输出超过上限 ${b.maxOutputBytes} 字节` };
    }

    record.requests += 1;
    record.inputTokens += Number(response?.usage?.inputTokens ?? inputTokens);
    record.outputTokens += Number(response?.usage?.outputTokens ?? estimateTokens(text));
    record.totalTokens += Number(response?.usage?.totalTokens ?? (inputTokens + estimateTokens(text)));

    return {
      ok: true,
      response: {
        text,
        model: response?.model ?? null,
        finishReason: response?.finishReason ?? 'stop',
        usage: {
          inputTokens: Number(response?.usage?.inputTokens ?? 0),
          outputTokens: Number(response?.usage?.outputTokens ?? 0),
          totalTokens: Number(response?.usage?.totalTokens ?? 0),
        },
        providerRequestId: response?.providerRequestId ?? null,
        latencyMs: response?.latencyMs ?? null,
        providerId: request.providerId,
      },
      budget: getBudgetStatus(runId),
    };
  }

  function getBudgetStatus(runId) {
    const record = usage.get(runId);
    if (!record) return null;
    const b = record.budget;
    return {
      maxModelRequests: b.maxModelRequests,
      maxInputTokens: b.maxInputTokens,
      maxOutputTokens: b.maxOutputTokens,
      maxTotalTokens: b.maxTotalTokens,
      maxWallClockMs: b.maxWallClockMs,
      usedModelRequests: record.requests,
      usedInputTokens: record.inputTokens,
      usedOutputTokens: record.outputTokens,
      usedTotalTokens: record.totalTokens,
    };
  }

  function releaseRun(runId) {
    usage.delete(runId);
  }

  return Object.freeze({ handleRequest, getBudgetStatus, releaseRun, DEFAULT_RUN_BUDGET });
}

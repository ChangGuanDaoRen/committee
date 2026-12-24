// Fake Model Provider（POC-12）。
//
// 确定性、无网络、无凭据。用于测试与演示。
// 支持脚本化响应：responses 数组按顺序返回；耗尽后返回默认文本。

import crypto from 'node:crypto';
import { ModelError, MODEL_ERROR } from './model-errors.mjs';

export const FAKE_MODEL_PROVIDER_ID = 'fake-model';

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

export function createFakeModelProvider({
  providerId = FAKE_MODEL_PROVIDER_ID,
  responses = null,
  defaultText = 'FAKE_MODEL_OK',
  model = 'fake-model-v1',
  now = () => Date.now(),
} = {}) {
  let index = 0;
  let closed = false;

  function nextResponse(request) {
    if (Array.isArray(responses) && index < responses.length) {
      const item = responses[index++];
      return typeof item === 'function' ? item(request) : item;
    }
    return { text: defaultText, finishReason: 'stop' };
  }

  return {
    providerId,
    providerVersion: '1.0.0',
    testOnly: true,
    kind: 'fake',

    describeCapabilities() {
      return {
        providerId,
        providerVersion: '1.0.0',
        kind: 'fake',
        supportsStreaming: false,
        supportsTools: false,
        models: [model],
        credentialRequired: false,
        networkRequired: false,
      };
    },

    async prepare() { return { ready: true, providerId }; },

    async generate({ messages = [], maxOutputTokens = 256 } = {}) {
      if (closed) throw new ModelError('Provider 已关闭', { code: MODEL_ERROR.PROVIDER_ERROR });
      const started = now();
      const response = await Promise.resolve(nextResponse({ messages, maxOutputTokens }));
      const text = String(response.text ?? '');
      const inputText = messages.map((m) => String(m?.content ?? '')).join('\n');
      const inputTokens = estimateTokens(inputText);
      const outputTokens = estimateTokens(text);
      if (outputTokens > maxOutputTokens) {
        return {
          text: text.slice(0, maxOutputTokens * 4),
          truncated: true,
          model: response.model ?? model,
          finishReason: 'length',
          usage: { inputTokens, outputTokens: maxOutputTokens, totalTokens: inputTokens + maxOutputTokens },
          providerRequestId: `fake-${crypto.randomBytes(6).toString('hex')}`,
          latencyMs: Math.max(0, now() - started),
        };
      }
      return {
        text,
        truncated: false,
        model: response.model ?? model,
        finishReason: response.finishReason ?? 'stop',
        usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
        providerRequestId: `fake-${crypto.randomBytes(6).toString('hex')}`,
        latencyMs: Math.max(0, now() - started),
      };
    },

    async stream({ messages, maxOutputTokens, onChunk } = {}) {
      const result = await this.generate({ messages, maxOutputTokens });
      if (typeof onChunk === 'function') onChunk({ delta: result.text, done: true });
      return result;
    },

    async estimateCost() {
      return { amount: null, currency: null, confidence: 'unknown', note: 'Fake Provider 无真实计费' };
    },

    async inspect() {
      return { providerId, kind: 'fake', ready: !closed };
    },

    async close() { closed = true; },
    __isClosedForTests() { return closed; },
    __resetForTests() { index = 0; },
  };
}

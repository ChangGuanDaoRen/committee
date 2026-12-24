// OpenAI-compatible Provider（POC-12 参考实现）。
//
// 安全边界：
//   - 端点由宿主配置决定，Agent 请求不能指定 baseURL/headers/apiKey。
//   - 只允许 HTTPS（test_only 下允许 http://127.0.0.1 回环 Fixture）。
//   - 禁止重定向、限制请求/响应体大小、连接/读取/总超时。
//   - 凭据只从宿主传入的 credentialProvider 读取，不写入请求日志。

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { ModelError, MODEL_ERROR } from './model-errors.mjs';

export const OPENAI_COMPATIBLE_PROVIDER_KIND = 'openai-compatible';

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/** 解析并校验端点：只允许 https；testOnly 时允许回环 http。 */
export function validateEndpoint(rawUrl, { testOnly = false } = {}) {
  let url;
  try { url = new URL(rawUrl); } catch {
    throw new ModelError(`Provider 端点非法：${String(rawUrl).slice(0, 80)}`, { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
  }
  const host = url.hostname;
  if (url.username || url.password) {
    throw new ModelError('Provider 端点不得包含凭据', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
  }
  if (url.protocol === 'https:') {
    if (isLoopbackHost(host) && !testOnly) {
      throw new ModelError('生产 Provider 不允许回环地址', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
    }
    return url;
  }
  if (url.protocol === 'http:' && testOnly && isLoopbackHost(host)) {
    return url;
  }
  throw new ModelError(`Provider 端点必须为 HTTPS（或 test_only 回环 HTTP）：${url.protocol}//${host}`, {
    code: MODEL_ERROR.ENDPOINT_FORBIDDEN,
  });
}

export function createOpenAiCompatibleProvider({
  providerId = 'openai-compatible',
  baseUrl,
  model = 'gpt-4o-mini',
  apiKey = null,
  testOnly = false,
  timeoutMs = 30000,
  now = () => Date.now(),
  requestOverride = null,
} = {}) {
  const url = validateEndpoint(baseUrl, { testOnly });
  const endpoint = new URL('/v1/chat/completions', url.origin);
  let closed = false;

  function doRequest(payload) {
    if (requestOverride) return requestOverride({ endpoint, payload, apiKey });
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    if (body.length > MAX_REQUEST_BYTES) {
      return Promise.reject(new ModelError('模型请求体超过上限', { code: MODEL_ERROR.REQUEST_INVALID }));
    }
    const transport = endpoint.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = transport.request({
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80),
        path: endpoint.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        timeout: timeoutMs,
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          reject(new ModelError('Provider 重定向被拒绝', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN }));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy();
            reject(new ModelError('Provider 响应体超过上限', { code: MODEL_ERROR.RESPONSE_TOO_LARGE }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new ModelError(`Provider 返回 HTTP ${res.statusCode}`, {
              code: MODEL_ERROR.PROVIDER_ERROR, details: { status: res.statusCode },
            }));
            return;
          }
          try { resolve(JSON.parse(text)); } catch {
            reject(new ModelError('Provider 响应不是合法 JSON', { code: MODEL_ERROR.PROVIDER_ERROR }));
          }
        });
      });
      req.on('timeout', () => {
        req.destroy();
        reject(new ModelError('Provider 请求超时', { code: MODEL_ERROR.TIMEOUT }));
      });
      req.on('error', (error) => {
        reject(new ModelError(`Provider 连接失败：${error?.code ?? error?.message ?? error}`, {
          code: MODEL_ERROR.PROVIDER_ERROR, cause: error,
        }));
      });
      req.write(body);
      req.end();
    });
  }

  return {
    providerId,
    providerVersion: '1.0.0',
    testOnly,
    kind: OPENAI_COMPATIBLE_PROVIDER_KIND,

    describeCapabilities() {
      return {
        providerId,
        providerVersion: '1.0.0',
        kind: OPENAI_COMPATIBLE_PROVIDER_KIND,
        supportsStreaming: false,
        supportsTools: false,
        models: [model],
        credentialRequired: true,
        credentialConfigured: Boolean(apiKey),
        networkRequired: true,
        endpointKind: testOnly ? 'loopback-test' : 'https',
      };
    },

    async prepare() {
      if (!apiKey && !requestOverride) {
        return { ready: false, providerId, reason: MODEL_ERROR.CREDENTIAL_MISSING };
      }
      return { ready: true, providerId };
    },

    async generate({ messages = [], maxOutputTokens = 512 } = {}) {
      if (closed) throw new ModelError('Provider 已关闭', { code: MODEL_ERROR.PROVIDER_ERROR });
      const started = now();
      const response = await doRequest({
        model,
        messages,
        max_tokens: maxOutputTokens,
        stream: false,
      });
      const text = response?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') {
        throw new ModelError('Provider 响应缺少 choices[0].message.content', { code: MODEL_ERROR.PROVIDER_ERROR });
      }
      const usage = response.usage ?? {};
      return {
        text,
        model: response.model ?? model,
        finishReason: response?.choices?.[0]?.finish_reason ?? 'stop',
        usage: {
          inputTokens: Number(usage.prompt_tokens ?? 0),
          outputTokens: Number(usage.completion_tokens ?? 0),
          totalTokens: Number(usage.total_tokens ?? 0),
        },
        providerRequestId: response.id ?? `req-${crypto.randomBytes(6).toString('hex')}`,
        latencyMs: Math.max(0, now() - started),
      };
    },

    async stream(args = {}) {
      const result = await this.generate(args);
      if (typeof args.onChunk === 'function') args.onChunk({ delta: result.text, done: true });
      return result;
    },

    async estimateCost() {
      return { amount: null, currency: null, confidence: 'unknown', note: '未配置价格表' };
    },

    async inspect() {
      return { providerId, kind: OPENAI_COMPATIBLE_PROVIDER_KIND, ready: !closed, endpointKind: testOnly ? 'loopback-test' : 'https' };
    },

    async close() { closed = true; },
  };
}

// OpenAI-compatible Provider（POC-12.1）。
//
// 安全边界：
//   - 端点只来自宿主配置；生产必须显式 allowedHosts。
//   - 只允许 HTTPS；test_only 才允许回环 HTTP Fixture。
//   - DNS A/AAAA 全部解析并逐一校验；私有/保留地址拒绝；混合地址拒绝。
//   - 连接时固定已验证 IP（DNS rebinding 防护），TLS SNI/证书仍用原 Hostname。
//   - 禁止重定向、URL UserInfo、Fragment、任意 path/port；请求/响应大小限制。
//   - AbortSignal 会真正 destroy 底层请求。
//   - 凭据由 credentialProvider 闭包提供，不进入返回值/日志/SQLite。
//   - supportsStreaming=false，stream() 只是兼容包装，不宣称真实 streaming。
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import crypto from 'node:crypto';
import { ModelError, MODEL_ERROR } from './model-errors.mjs';

export const OPENAI_COMPATIBLE_PROVIDER_KIND = 'openai-compatible';
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function parseIpv4(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

/** IPv4 / IPv6 私有、保留、回环、链路本地、未指定、多播地址判断。 */
export function isPrivateOrReservedAddress(ip) {
  if (typeof ip !== 'string' || net.isIP(ip) === 0) return true;
  if (ip.includes(':')) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('ff')) return true;
    if (lower.startsWith('2001:db8')) return true;
    if (lower.startsWith('2001:10') || lower.startsWith('2001:2')) return true;
    if (lower.startsWith('100:')) return true;
    if (lower.startsWith('2002:')) return true;
    if (lower.startsWith('3fff:')) return true;
    if (lower.startsWith('5f00:')) return true;
    if (lower.startsWith('64:ff9b')) return true;
    if (lower.startsWith('::ffff:')) return isPrivateOrReservedAddress(lower.slice('::ffff:'.length));
    return false;
  }
  const p = parseIpv4(ip);
  if (!p) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 192 && b === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 88) return true; // 192.88.99.0/24
  if (a === 198 && b === 51) return true; // 198.51.100.0/24
  if (a === 203 && b === 0) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/** 基础 URL 校验（同步；不做 DNS）。 */
export function validateEndpoint(rawUrl, { testOnly = false, allowedHosts = null, allowedPorts = [443] } = {}) {
  let url;
  try { url = new URL(rawUrl); } catch {
    throw new ModelError(`Provider 端点非法：${String(rawUrl).slice(0, 80)}`, { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
  }
  const host = url.hostname.toLowerCase();
  if (url.username || url.password) throw new ModelError('Provider 端点不得包含凭据', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
  if (url.hash) throw new ModelError('Provider 端点不得包含 Fragment', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
  if (!['', '/', '/v1', '/v1/'].includes(url.pathname)) {
    throw new ModelError('Provider 端点 path 只能是 / 或 /v1（最终路径由 Provider 固定）', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
  }
  if (url.protocol === 'https:') {
    const port = url.port ? Number(url.port) : 443;
    if (!testOnly && !(Array.isArray(allowedPorts) && allowedPorts.includes(port))) {
      throw new ModelError(`Provider 端口不在 allowlist：${port}`, { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
    }
    if (!testOnly) {
      if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) {
        throw new ModelError('生产 Provider 必须配置宿主 allowedHosts', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
      }
      if (!allowedHosts.map((h) => String(h).toLowerCase()).includes(host)) {
        throw new ModelError(`Provider Host 不在 allowlist：${host}`, { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
      }
    } else if (isLoopbackHost(host)) {
      throw new ModelError('test_only 回环地址请使用 http:// 本地 Fixture', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
    }
    return url;
  }
  if (url.protocol === 'http:' && testOnly && isLoopbackHost(host)) return url;
  throw new ModelError(`Provider 端点必须为 HTTPS（test_only 只允许回环 HTTP）：${url.protocol}//${host}`, {
    code: MODEL_ERROR.ENDPOINT_FORBIDDEN,
  });
}

/** 解析 DNS 并验证全部 A/AAAA；返回固定 IP 列表。 */
export async function resolveAndValidateEndpoint(url, { testOnly = false, lookup = dns.promises.lookup } = {}) {
  const host = url.hostname;
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedAddress(host) && !(testOnly && isLoopbackHost(host))) {
      throw new ModelError(`Provider 指向私有/保留地址：${host}`, { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
    }
    return [{ address: host, family: net.isIP(host) }];
  }
  let records;
  try { records = await lookup(host, { all: true, verbatim: true }); } catch (error) {
    throw new ModelError(`Provider DNS 解析失败：${host}`, { code: MODEL_ERROR.PROVIDER_ERROR, cause: error });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new ModelError(`Provider DNS 无结果：${host}`, { code: MODEL_ERROR.PROVIDER_ERROR });
  }
  const addresses = records.map((r) => ({ address: r.address, family: r.family ?? net.isIP(r.address) }));
  for (const record of addresses) {
    if (isPrivateOrReservedAddress(record.address) && !(testOnly && isLoopbackHost(host))) {
      throw new ModelError(`Provider DNS 指向私有/保留地址：${host} -> ${record.address}`, { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
    }
  }
  return addresses;
}

export function createOpenAiCompatibleProvider({
  providerId = 'openai-compatible',
  baseUrl,
  model = 'gpt-4o-mini',
  apiKey = null,
  credentialProvider = null,
  allowedHosts = null,
  allowedPorts = [443],
  testOnly = false,
  timeoutMs = 30000,
  now = () => Date.now(),
  requestOverride = null,
  lookup = dns.promises.lookup,
} = {}) {
  if (requestOverride && !testOnly) {
    throw new ModelError('requestOverride 只允许在 test_only Provider 中使用', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN });
  }
  const url = validateEndpoint(baseUrl, { testOnly, allowedHosts, allowedPorts });
  const endpoint = new URL('/v1/chat/completions', url.origin);
  let closed = false;
  let pinned = null;

  function getCredential() {
    if (typeof credentialProvider === 'function') return credentialProvider();
    return apiKey;
  }

  async function ensurePinned() {
    if (pinned) return pinned;
    pinned = await resolveAndValidateEndpoint(url, { testOnly, lookup });
    return pinned;
  }

  function doRequest(payload, signal) {
    if (requestOverride) return requestOverride({ endpoint, payload, signal, getCredential });
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    if (body.length > MAX_REQUEST_BYTES) {
      return Promise.reject(new ModelError('模型请求体超过上限', { code: MODEL_ERROR.REQUEST_INVALID }));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
      const transport = endpoint.protocol === 'https:' ? https : http;
      const requestOptions = {
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80),
        path: endpoint.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          ...(getCredential() ? { authorization: `Bearer ${getCredential()}` } : {}),
        },
        timeout: timeoutMs,
      };
      if (pinned && pinned.length > 0) {
        // 固定已验证 IP；TLS SNI / 证书校验仍使用原始 hostname（Node 的 servername 默认取 hostname）。
        requestOptions.lookup = (hostname, options, callback) => {
          callback(null, pinned[0].address, pinned[0].family);
        };
      }
      const req = transport.request(requestOptions, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          finish(reject, new ModelError('Provider 重定向被拒绝', { code: MODEL_ERROR.ENDPOINT_FORBIDDEN }));
          return;
        }
        const chunks = []; let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy();
            finish(reject, new ModelError('Provider 响应体超过上限', { code: MODEL_ERROR.RESPONSE_TOO_LARGE }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            finish(reject, new ModelError(`Provider 返回 HTTP ${res.statusCode}`, {
              code: MODEL_ERROR.PROVIDER_ERROR, details: { status: res.statusCode },
            }));
            return;
          }
          try { finish(resolve, JSON.parse(text)); } catch {
            finish(reject, new ModelError('Provider 响应不是合法 JSON', { code: MODEL_ERROR.PROVIDER_ERROR }));
          }
        });
      });
      const onAbort = () => { req.destroy(new Error('ABORTED')); finish(reject, new ModelError('Provider 请求已取消', { code: 'RUN_CANCELLED' })); };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('timeout', () => { req.destroy(); finish(reject, new ModelError('Provider 请求超时', { code: MODEL_ERROR.TIMEOUT })); });
      req.on('error', (error) => {
        finish(reject, new ModelError(`Provider 连接失败：${error?.code ?? error?.message ?? error}`, {
          code: signal?.aborted ? 'RUN_CANCELLED' : MODEL_ERROR.PROVIDER_ERROR, cause: error,
        }));
      });
      req.on('close', () => { if (signal) signal.removeEventListener?.('abort', onAbort); });
      req.write(body); req.end();
    });
  }

  return {
    providerId,
    providerVersion: '1.1.0',
    testOnly: testOnly === true,
    kind: OPENAI_COMPATIBLE_PROVIDER_KIND,

    describeCapabilities() {
      return {
        providerId, providerVersion: '1.1.0', kind: OPENAI_COMPATIBLE_PROVIDER_KIND,
        supportsStreaming: false, supportsTools: false, models: [model],
        credentialRequired: true, credentialConfigured: Boolean(getCredential()),
        networkRequired: true, endpointKind: testOnly ? 'loopback-test' : 'https',
      };
    },

    async prepare() {
      if (!getCredential() && !requestOverride) return { ready: false, providerId, reason: MODEL_ERROR.CREDENTIAL_MISSING };
      try { await ensurePinned(); return { ready: true, providerId }; } catch (error) {
        return { ready: false, providerId, reason: error.code ?? MODEL_ERROR.ENDPOINT_FORBIDDEN };
      }
    },

    async generate({ messages = [], maxOutputTokens = 512, signal = null } = {}) {
      if (closed) throw new ModelError('Provider 已关闭', { code: MODEL_ERROR.PROVIDER_ERROR });
      await ensurePinned();
      const started = now();
      const response = await doRequest({ model, messages, max_tokens: maxOutputTokens, stream: false }, signal);
      const text = response?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new ModelError('Provider 响应缺少 choices[0].message.content', { code: MODEL_ERROR.PROVIDER_ERROR });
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
        usageConfidence: 'provider_reported',
        providerRequestId: response.id ?? `req-${crypto.randomBytes(6).toString('hex')}`,
        latencyMs: Math.max(0, now() - started),
      };
    },

    async stream(args = {}) {
      const result = await this.generate(args);
      if (typeof args.onChunk === 'function') args.onChunk({ delta: result.text, done: true });
      return result;
    },

    async estimateCost() { return { amount: null, currency: null, confidence: 'unknown', note: '未配置价格表' }; },
    async inspect() { return { providerId, kind: OPENAI_COMPATIBLE_PROVIDER_KIND, ready: !closed, endpointKind: testOnly ? 'loopback-test' : 'https' }; },
    async close() { closed = true; },
  };
}

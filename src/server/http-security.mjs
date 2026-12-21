// HTTP 安全措施（POC-06）。
//
// 覆盖：
// - Host Header 校验（只接受本地预期 Host）
// - Origin / Same-Origin 检查
// - CSRF Token
// - 安全响应头（CSP / nosniff / no-referrer / DENY / Permissions-Policy / no-store）
// - Body 大小限制
// - 不允许开放 CORS

import crypto from 'node:crypto';
import { HttpError, HTTP_ERROR } from './http-errors.mjs';

/** 允许的 Host（loopback）。 */
export const ALLOWED_HOSTS = Object.freeze([
  '127.0.0.1', 'localhost', '[::1]',
]);

/** 单请求 Body 上限。 */
export const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

/**
 * 校验 Host Header。
 *
 * 只接受 127.0.0.1 / localhost / [::1]（可带端口）。
 */
export function assertAllowedHost(hostHeader, { expectedPort = null } = {}) {
  if (typeof hostHeader !== 'string' || hostHeader === '') {
    throw new HttpError(400, HTTP_ERROR.HOST, '缺少 Host Header');
  }
  // 拆 host:port（IPv6 用 [::1]:port 形式）
  let host;
  let port = null;
  if (hostHeader.startsWith('[')) {
    const close = hostHeader.indexOf(']');
    host = hostHeader.slice(0, close + 1);
    const rest = hostHeader.slice(close + 1);
    if (rest.startsWith(':')) port = rest.slice(1);
  } else {
    const idx = hostHeader.lastIndexOf(':');
    if (idx > 0) { host = hostHeader.slice(0, idx); port = hostHeader.slice(idx + 1); }
    else host = hostHeader;
  }
  if (!ALLOWED_HOSTS.includes(host)) {
    throw new HttpError(400, HTTP_ERROR.HOST, `不接受该 Host：${host}`);
  }
  if (expectedPort !== null && port !== null && String(port) !== String(expectedPort)) {
    throw new HttpError(400, HTTP_ERROR.HOST, '端口与预期不符');
  }
  return { host, port };
}

/**
 * 校验 Origin / Same-Origin。
 *
 * 写请求必须带 Origin 或 Referer，且必须是本服务自己的源。
 */
export function assertSameOrigin(req, { expectedPort = null } = {}) {
  const origin = req.headers.origin;
  if (!origin) {
    // 没有 Origin 时看 Referer；两者都没有则拒绝写请求
    const referer = req.headers.referer;
    if (!referer) {
      throw new HttpError(403, HTTP_ERROR.ORIGIN, '写请求必须带 Origin 或 Referer');
    }
    let url;
    try { url = new URL(referer); } catch { throw new HttpError(403, HTTP_ERROR.ORIGIN, 'Referer 非法'); }
    return assertSameOriginUrl(url, { expectedPort });
  }
  let url;
  try { url = new URL(origin); } catch { throw new HttpError(403, HTTP_ERROR.ORIGIN, 'Origin 非法'); }
  return assertSameOriginUrl(url, { expectedPort });
}

function assertSameOriginUrl(url, { expectedPort }) {
  const host = url.hostname;
  const normalizedHost = host === '::1' ? '[::1]' : host;
  if (!ALLOWED_HOSTS.includes(normalizedHost)) {
    throw new HttpError(403, HTTP_ERROR.ORIGIN, 'Origin 不是本地源');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(403, HTTP_ERROR.ORIGIN, 'Origin 协议不被接受');
  }
  if (expectedPort !== null && url.port !== '' && url.port !== String(expectedPort)) {
    throw new HttpError(403, HTTP_ERROR.ORIGIN, 'Origin 端口与预期不符');
  }
  return true;
}

/**
 * 安全响应头。
 *
 * CSP 不依赖任何第三方 CDN / 字体 / 远程脚本。
 */
export function securityHeaders({ isApi = false } = {}) {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  return {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), payment=()',
    'Cache-Control': isApi ? 'no-store' : 'no-cache',
    // 不开放 CORS：不设置 Access-Control-Allow-Origin
  };
}

/**
 * CSRF Token 管理。
 *
 * Token 绑定到 Session，写请求必须带 X-CSRF-Token。
 */
export function createCsrfTokens() {
  /** sessionId → token */
  const tokens = new Map();

  function issue(sessionId) {
    const token = crypto.randomBytes(32).toString('base64url');
    tokens.set(sessionId, token);
    return token;
  }

  function verify(sessionId, provided) {
    const expected = tokens.get(sessionId);
    if (!expected) return false;
    if (typeof provided !== 'string' || provided === '') return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function revoke(sessionId) {
    tokens.delete(sessionId);
  }

  return Object.freeze({ issue, verify, revoke });
}

/**
 * 读取请求 Body，强制大小上限。
 */
export function readBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, HTTP_ERROR.PAYLOAD_TOO_LARGE, `请求体超过上限 ${maxBytes} 字节`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (error) => reject(error));
  });
}

/** 解析 JSON Body。 */
export async function readJsonBody(req, options) {
  const contentType = String(req.headers['content-type'] ?? '');
  if (!contentType.includes('application/json')) {
    throw new HttpError(415, HTTP_ERROR.UNSUPPORTED_MEDIA_TYPE, '写请求必须使用 application/json');
  }
  const text = await readBody(req, options);
  if (text.trim() === '') return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '请求体必须是 JSON 对象');
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '请求体不是合法 JSON');
  }
}

/**
 * 简单 Rate Limiter（固定窗口）。
 */
export function createRateLimiter({ windowMs = 60_000, maxRequests = 300 } = {}) {
  /** key → { count, resetAt } */
  const buckets = new Map();

  function check(key) {
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { ok: true, remaining: maxRequests - 1 };
    }
    bucket.count += 1;
    if (bucket.count > maxRequests) {
      return { ok: false, remaining: 0, retryAfterMs: bucket.resetAt - now };
    }
    return { ok: true, remaining: maxRequests - bucket.count };
  }

  function reset(key) { buckets.delete(key); }

  return Object.freeze({ check, reset, windowMs, maxRequests });
}

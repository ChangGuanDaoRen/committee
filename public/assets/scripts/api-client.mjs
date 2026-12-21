// API 客户端（POC-06）。
//
// 只调用本地 JSON API；不接受前端传入身份。
// 所有写请求自动带 CSRF Token 与 credentials: same-origin。

let csrfToken = null;

export function setCsrfToken(token) { csrfToken = token; }
export function getCsrfToken() { return csrfToken; }

async function request(method, path, body = null) {
  const headers = {};
  if (body !== null) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;

  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === null ? undefined : JSON.stringify(body),
  });

  let payload = null;
  try { payload = await res.json(); } catch { payload = null; }

  if (!res.ok) {
    const err = new Error(payload?.error?.message ?? `HTTP ${res.status}`);
    err.code = payload?.error?.code ?? 'HTTP_ERROR';
    err.status = res.status;
    throw err;
  }
  return payload;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body ?? {}),
  del: (path) => request('DELETE', path),
};

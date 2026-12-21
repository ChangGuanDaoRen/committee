// Local Server 测试（POC-06）。
//
// 覆盖 Loopback 绑定、Host 校验、Origin、CSRF、Session、Cookie 属性、
// 伪造身份、路径穿越、Body 超限、错误脱敏、限流、生产锁定。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createApp } from '../../src/server/app.mjs';
import {
  assertAllowedHost, assertSameOrigin, securityHeaders, createCsrfTokens, createRateLimiter,
} from '../../src/server/http-security.mjs';
import { createStaticServer } from '../../src/server/static-server.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 建一个带 demo-a 身份的 test_only 组织。 */
async function setupDemo(t, prefix) {
  const dir = tmp(t, prefix);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'demo-a', kind: 'agent', displayName: 'Demo A' });
  const m = c.commands.grantMembership(root, { principalId: 'demo-a', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'demo-a', committeeId: seed.committeeId, membershipId: m,
    actions: ['knowledge.item.create', 'knowledge.item.read', 'knowledge.item.search'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: ['confidential'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });

  const app = createApp({
    committee: c, mode: 'test_only',
    demoPersonas: { 'demo-a': 'demo-a' },
  });
  const srv = await app.start();
  t.after(async () => { try { await srv.stop(); } catch { /* 已关闭 */ } try { c.close(); } catch { /* 已关闭 */ } });
  return { c, srv, base: srv.url, dir, seed };
}

async function login(base, persona = 'demo-a') {
  const r = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ persona }),
  });
  const body = await r.json();
  const cookie = r.headers.get('set-cookie');
  return { status: r.status, body, cookie, sid: cookie ? cookie.split(';')[0] : null };
}

// ---- 绑定与 Host ----

test('SV1：只绑定 loopback', async (t) => {
  const { srv } = await setupDemo(t, 'committee-sv1-');
  assert.ok(['127.0.0.1', 'localhost'].includes(srv.host));
  assert.match(srv.url, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
});

test('SV2：拒绝非 loopback 绑定', async () => {
  const { startHttpServer } = await import('../../src/server/http-server.mjs');
  await assert.rejects(() => startHttpServer({
    router: { handle: () => {} }, staticServer: { handle: () => {} }, host: '0.0.0.0',
  }), /只允许绑定 loopback/);
});

test('SV3：Host Header 校验', () => {
  assert.doesNotThrow(() => assertAllowedHost('127.0.0.1:8080'));
  assert.doesNotThrow(() => assertAllowedHost('localhost'));
  assert.doesNotThrow(() => assertAllowedHost('[::1]:8080'));
  for (const bad of ['evil.com', '0.0.0.0:80', '192.168.1.1:8080', '']) {
    assert.throws(() => assertAllowedHost(bad), (e) => e.code === 'HTTP_HOST_REJECTED', `${bad} 应被拒绝`);
  }
});

test('SV4：非本地 Host 请求被拒绝', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv4-');
  // Node 的 fetch 不允许覆盖 Host，必须用 http.request
  const http = await import('node:http');
  const url = new URL(`${base}/api/v1/status`);
  const result = await new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname, port: url.port, path: url.pathname,
      headers: { Host: 'evil.com' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(result.status, 400);
  assert.equal(JSON.parse(result.body).error.code, 'HTTP_HOST_REJECTED');
});

// ---- Origin / CSRF ----

test('SV5：非本地 Origin 被拒绝', () => {
  assert.throws(() => assertSameOrigin({ headers: { origin: 'https://evil.com' } }),
    (e) => e.code === 'HTTP_ORIGIN_REJECTED');
  assert.doesNotThrow(() => assertSameOrigin({ headers: { origin: 'http://127.0.0.1:8080' } }));
});

test('SV6：写请求缺 CSRF 被拒绝', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv6-');
  const { sid } = await login(base);
  const r = await fetch(`${base}/api/v1/knowledge/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sid },
    body: JSON.stringify({ kind: 'personal_private', title: 'T', content: 'x', ownerPrincipalId: 'demo-a' }),
  });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'HTTP_CSRF_INVALID');
});

test('SV7：CSRF Token 绑定 Session', () => {
  const csrf = createCsrfTokens();
  const t1 = csrf.issue('s1');
  const t2 = csrf.issue('s2');
  assert.equal(csrf.verify('s1', t1), true);
  assert.equal(csrf.verify('s2', t1), false, '不能跨 Session 使用');
  assert.equal(csrf.verify('s1', t2), false);
  assert.equal(csrf.verify('s1', 'garbage'), false);
});

// ---- Session / Cookie ----

test('SV8：登录返回 HttpOnly + SameSite=Strict Cookie', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv8-');
  const { status, cookie } = await login(base);
  assert.equal(status, 200);
  assert.ok(cookie.includes('HttpOnly'));
  assert.ok(cookie.includes('SameSite=Strict'));
  assert.ok(cookie.includes('Path=/'));
});

test('SV9：未登录访问受保护接口被拒', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv9-');
  for (const p of ['/api/v1/dashboard', '/api/v1/organization/committees',
    '/api/v1/authorization/mandates', '/api/v1/knowledge/items']) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 401, `${p} 应要求登录`);
  }
});

test('SV10：登出后 Session 失效', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv10-');
  const { sid } = await login(base);
  let r = await fetch(`${base}/api/v1/dashboard`, { headers: { Cookie: sid } });
  assert.equal(r.status, 200);

  await fetch(`${base}/api/v1/session`, {
    method: 'DELETE', headers: { Origin: base, Cookie: sid },
  });
  r = await fetch(`${base}/api/v1/dashboard`, { headers: { Cookie: sid } });
  assert.equal(r.status, 401, '登出后不得继续访问');
});

test('SV11：未知 Demo 身份被拒绝', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv11-');
  const r = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ persona: 'attacker-root' }),
  });
  assert.equal(r.status, 500);
  assert.equal((await r.json()).error.code, 'HTTP_INTERNAL');
});

test('SV12：不能通过 body 提交 principalId 伪造身份', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv12-');
  const { sid, body: loginBody } = await login(base);
  // body 里塞 principalId 试图冒充别人；服务端只用 Session 身份
  const r = await fetch(`${base}/api/v1/knowledge/items`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: base,
      Cookie: sid, 'X-CSRF-Token': loginBody.csrfToken,
    },
    body: JSON.stringify({
      kind: 'personal_private', title: 'T', content: 'x',
      ownerPrincipalId: 'someone-else', principalId: 'someone-else', actorRef: 'principal:root',
    }),
  });
  // 要么被归属校验拒绝，要么按真实身份（demo-a）创建 —— 绝不能用伪造身份
  // 关键断言：绝不能用 body 里的伪造身份创建成功。
  // 两种正确结果：被归属校验拒绝（403），或按真实 Session 身份创建（201）。
  assert.ok([201, 403].includes(r.status), `伪造身份不得被采纳，实际 ${r.status}`);
  if (r.status === 201) {
    const created = await r.json();
    const item = await fetch(`${base}/api/v1/knowledge/items/${created.itemId}`, { headers: { Cookie: sid } });
    const got = await item.json();
    assert.equal(got.item.ownerPrincipalId, 'demo-a', '必须按 Session 身份创建');
    assert.notEqual(got.item.ownerPrincipalId, 'someone-else');
  } else {
    const err = await r.json();
    assert.ok(err.error.code.includes('OWNER') || err.error.code.includes('AUTH'),
      `拒绝原因应是归属/授权，实际 ${err.error.code}`);
  }
});

// ---- 路径穿越 ----

test('SV13：静态文件路径穿越被拒绝', (t) => {
  const root = tmp(t, 'committee-sv13-');
  fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  const ss = createStaticServer({ root });
  for (const bad of ['/../package.json', '/..%2fpackage.json', '/a/../../x', '/.env']) {
    assert.throws(() => ss.resolvePath(bad), (e) => [403, 404, 400].includes(e.status), `${bad} 应被拒绝`);
  }
});

test('SV14：不允许服务 .map 与隐藏文件', (t) => {
  const root = tmp(t, 'committee-sv14-');
  fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  const ss = createStaticServer({ root });
  assert.throws(() => ss.resolvePath('/app.js.map'), (e) => e.status === 404);
  assert.throws(() => ss.resolvePath('/.git/config'), (e) => e.status === 404);
});

// ---- Body 限制 ----

test('SV15：超大 Body 被拒绝', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv15-');
  const { sid, body: loginBody } = await login(base);
  const huge = 'x'.repeat(2 * 1024 * 1024);
  // 服务端在超限时会 destroy 连接（这是期望的 fail-closed 行为），
  // 客户端可能收到 413，也可能收到连接重置。两者都证明请求没有被处理。
  let ok = false;
  try {
    const r = await fetch(`${base}/api/v1/knowledge/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Origin: base,
        Cookie: sid, 'X-CSRF-Token': loginBody.csrfToken,
      },
      body: JSON.stringify({ kind: 'personal_private', title: 'T', content: huge, ownerPrincipalId: 'demo-a' }),
    });
    ok = r.status === 413;
  } catch {
    ok = true; // ECONNRESET：服务端已中断超限请求
  }
  assert.equal(ok, true, '超大 Body 必须被拒绝（413 或连接重置）');
});

test('SV16：非 JSON Content-Type 被拒绝', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv16-');
  const { sid, body: loginBody } = await login(base);
  const r = await fetch(`${base}/api/v1/knowledge/items`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain', Origin: base,
      Cookie: sid, 'X-CSRF-Token': loginBody.csrfToken,
    },
    body: 'plain text',
  });
  assert.equal(r.status, 415);
});

test('SV17：非法 JSON 被拒绝', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv17-');
  const { sid, body: loginBody } = await login(base);
  const r = await fetch(`${base}/api/v1/knowledge/items`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: base,
      Cookie: sid, 'X-CSRF-Token': loginBody.csrfToken,
    },
    body: '{not json',
  });
  assert.equal(r.status, 400);
});

// ---- 错误脱敏 ----

test('SV18：错误响应不泄漏内部细节', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv18-');
  const r = await fetch(`${base}/api/v1/nonexistent`);
  const text = await r.text();
  for (const leak of ['C:\\', '/src/', 'at Object.', 'SELECT ', 'password', 'apiKey']) {
    assert.equal(text.includes(leak), false, `错误响应不得包含 ${leak}`);
  }
});

// ---- 安全头 ----

test('SV19：安全响应头完整且无 CORS', () => {
  const h = securityHeaders({ isApi: true });
  assert.ok(h['Content-Security-Policy'].includes("default-src 'self'"));
  assert.equal(h['X-Content-Type-Options'], 'nosniff');
  assert.equal(h['Referrer-Policy'], 'no-referrer');
  assert.equal(h['X-Frame-Options'], 'DENY');
  assert.ok(h['Permissions-Policy']);
  assert.equal(h['Cache-Control'], 'no-store');
  assert.equal('Access-Control-Allow-Origin' in h, false, '不得开放 CORS');
});

test('SV20：CSP 不依赖第三方资源', () => {
  const csp = securityHeaders()['Content-Security-Policy'];
  for (const bad of ['http://', 'https://', 'cdn.', 'unpkg', 'jsdelivr']) {
    assert.equal(csp.includes(bad), false, `CSP 不得含 ${bad}`);
  }
});

// ---- 限流 ----

test('SV21：Rate Limiter 生效', () => {
  const rl = createRateLimiter({ maxRequests: 2, windowMs: 60_000 });
  assert.equal(rl.check('k').ok, true);
  assert.equal(rl.check('k').ok, true);
  assert.equal(rl.check('k').ok, false);
  // 不同 key 互不影响
  assert.equal(rl.check('other').ok, true);
});

// ---- 生产锁定 ----

test('SV22：production_locked 无 Demo 身份可用', async (t) => {
  const dir = tmp(t, 'committee-sv22-');
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  const app = createApp({ committee: c, mode: 'production_locked' });
  const srv = await app.start();
  t.after(async () => { try { await srv.stop(); } catch { /* */ } try { c.close(); } catch { /* */ } });

  // 没有 Demo 身份
  const r = await fetch(`${srv.url}/api/v1/session`);
  const body = await r.json();
  assert.equal(body.personas.length, 0);

  // 尝试用别名登录
  const r2 = await fetch(`${srv.url}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ persona: 'demo-a' }),
  });
  assert.equal(r2.status, 500);

  // status 显示 productionLocked
  const r3 = await fetch(`${srv.url}/api/v1/status`);
  const st = await r3.json();
  assert.equal(st.productionLocked, true);
  assert.equal(st.testOnly, false);
});

test('SV23：不暴露 __internal', async (t) => {
  const { base } = await setupDemo(t, 'committee-sv23-');
  const { sid } = await login(base);
  const r = await fetch(`${base}/api/v1/status`, { headers: { Cookie: sid } });
  const text = await r.text();
  assert.equal(text.includes('__internal'), false);
  assert.equal(text.includes('store'), false);
});

test('SV24：Demo 退出后所有 Session 失效', async (t) => {
  const { srv, base } = await setupDemo(t, 'committee-sv24-');
  const { sid } = await login(base);
  assert.equal((await fetch(`${base}/api/v1/dashboard`, { headers: { Cookie: sid } })).status, 200);
  srv.sessions.revokeAll();
  assert.equal((await fetch(`${base}/api/v1/dashboard`, { headers: { Cookie: sid } })).status, 401);
});

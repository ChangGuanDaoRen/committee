// UI 测试（POC-06）。
//
// 静态分析 + 实际 HTTP 加载。不引入浏览器依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createApp } from '../../src/server/app.mjs';
import { seedDemo, DEMO_PERSONAS } from '../../scripts/poc-06-seed.mjs';

const PUBLIC_DIR = path.resolve('public');

function readPublic(rel) {
  return fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');
}

// ---- 静态分析 ----

test('UI1：所有页面脚本存在', () => {
  const views = ['dashboard', 'organization', 'authorization', 'governance',
    'runtime', 'knowledge', 'migration', 'system'];
  for (const v of views) {
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, 'assets/scripts/views', `${v}.mjs`)), `缺少视图 ${v}`);
  }
  for (const f of ['app.mjs', 'router.mjs', 'api-client.mjs', 'state.mjs']) {
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, 'assets/scripts', f)), `缺少脚本 ${f}`);
  }
});

test('UI2：不使用 innerHTML 插入内容', () => {
  const files = [];
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.mjs')) files.push(p);
    }
  }
  walk(path.join(PUBLIC_DIR, 'assets/scripts'));
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    // 允许注释里提到 innerHTML（说明为什么不用），但不允许真实调用
    const code = src.split('\n')
      .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n');
    assert.equal(code.includes('.innerHTML'), false, `${path.basename(f)} 不得使用 innerHTML`);
    assert.equal(code.includes('insertAdjacentHTML'), false, `${path.basename(f)} 不得使用 insertAdjacentHTML`);
  }
});

test('UI3：不加载任何第三方资源', () => {
  const html = readPublic('index.html');
  // 只允许本站相对路径
  const externalRefs = html.match(/(?:src|href)="(https?:)?\/\/[^"]+"/g) ?? [];
  assert.deepEqual(externalRefs, [], '不得引用外部资源');
  // 不引用 CDN
  for (const bad of ['cdn.', 'unpkg', 'jsdelivr', 'googleapis', 'fonts.']) {
    assert.equal(html.includes(bad), false, `不得引用 ${bad}`);
  }
});

test('UI4：CSS 不使用外部字体/图片', () => {
  for (const f of ['tokens.css', 'layout.css', 'components.css', 'views.css']) {
    const css = readPublic(`assets/styles/${f}`);
    assert.equal(/@import\s+url\(\s*['"]?https?:/.test(css), false, `${f} 不得 @import 外部资源`);
    assert.equal(/url\(\s*['"]?https?:/.test(css), false, `${f} 不得引用外部 url()`);
  }
});

test('UI5：路由覆盖 8 个视图', () => {
  const src = readPublic('assets/scripts/router.mjs');
  for (const p of ['/dashboard', '/organization', '/authorization', '/governance',
    '/runtime', '/knowledge', '/migration', '/system']) {
    assert.ok(src.includes(p), `路由缺少 ${p}`);
  }
});

test('UI6：Demo 与 Locked 模式标识存在', () => {
  const banner = readPublic('assets/scripts/components/mode-banner.mjs');
  assert.ok(banner.includes('TEST ONLY'));
  assert.ok(banner.includes('SYNTHETIC DATA'));
  assert.ok(banner.includes('PRODUCTION LOCKED'));
});

test('UI7：Migration 页面显著标注 NO IMPORT', () => {
  const src = readPublic('assets/scripts/views/migration.mjs');
  assert.ok(src.includes('READ ONLY'));
  assert.ok(src.includes('DRY RUN ONLY'));
  assert.ok(src.includes('NO IMPORT'));
});

test('UI8：Governance 页面标注候选规则非正式', () => {
  const src = readPublic('assets/scripts/views/governance.mjs');
  assert.ok(src.includes('CANDIDATE'));
  assert.ok(src.includes('TEST ONLY'));
});

test('UI9：API 客户端带 CSRF 与 same-origin', () => {
  const src = readPublic('assets/scripts/api-client.mjs');
  assert.ok(src.includes('X-CSRF-Token'));
  assert.ok(src.includes("credentials: 'same-origin'"));
});

// ---- 实际 HTTP 加载 ----

async function startDemo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-ui-'));
  const seeded = await seedDemo({ dir });
  const app = createApp({ committee: seeded.committee, mode: 'test_only', demoPersonas: DEMO_PERSONAS });
  const srv = await app.start();
  t.after(async () => {
    try { await srv.stop(); } catch { /* 已关闭 */ }
    try { seeded.committee.close(); } catch { /* 已关闭 */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });
  return { srv, base: srv.url, committee: seeded.committee, seed: seeded.seed };
}

test('UI10：index.html 可加载且带安全头', async (t) => {
  const { base } = await startDemo(t);
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('content-security-policy').includes("default-src 'self'"));
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  const html = await r.text();
  assert.ok(html.includes('Committee'));
  assert.ok(html.includes('/assets/scripts/app.mjs'));
});

test('UI11：所有静态资源可加载', async (t) => {
  const { base } = await startDemo(t);
  const assets = [
    '/assets/styles/tokens.css', '/assets/styles/layout.css',
    '/assets/styles/components.css', '/assets/styles/views.css',
    '/assets/scripts/app.mjs', '/assets/scripts/router.mjs',
    '/assets/scripts/api-client.mjs', '/assets/scripts/state.mjs',
    '/assets/scripts/components/dom.mjs', '/assets/scripts/components/mode-banner.mjs',
    '/assets/scripts/views/dashboard.mjs', '/assets/scripts/views/knowledge.mjs',
    '/favicon.svg',
  ];
  for (const a of assets) {
    const r = await fetch(`${base}${a}`);
    assert.equal(r.status, 200, `${a} 应可加载`);
  }
});

test('UI12：Demo 登录后可访问所有 API', async (t) => {
  const { base, seed } = await startDemo(t);
  const loginRes = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ persona: 'organizer-demo' }),
  });
  const login = await loginRes.json();
  const sid = loginRes.headers.get('set-cookie').split(';')[0];

  // POC-07：需要 committeeId 的端点必须显式带上（不再允许「是成员即可读全部」）
  const cid = encodeURIComponent(seed.committeeId);
  const endpoints = [
    '/api/v1/dashboard', '/api/v1/organization/committees',
    `/api/v1/organization/principals?committeeId=${cid}`,
    `/api/v1/organization/memberships?committeeId=${cid}`,
    `/api/v1/organization/roles?committeeId=${cid}`,
    `/api/v1/authorization/mandates?committeeId=${cid}`,
    `/api/v1/authorization/delegations?committeeId=${cid}`,
    `/api/v1/governance/meetings?committeeId=${cid}`,
    `/api/v1/governance/proposals?committeeId=${cid}`,
    `/api/v1/governance/votes?committeeId=${cid}`,
    `/api/v1/governance/decisions?committeeId=${cid}`,
    `/api/v1/governance/minutes?committeeId=${cid}`,
    `/api/v1/runtime/runs?committeeId=${cid}`,
    `/api/v1/audit/tool-invocations?committeeId=${cid}`,
    '/api/v1/knowledge/spaces', '/api/v1/knowledge/items',
    '/api/v1/migration/sources', '/api/v1/migration/status?source=central',
  ];
  for (const e of endpoints) {
    const r = await fetch(`${base}${e}`, { headers: { Cookie: sid } });
    assert.equal(r.status, 200, `${e} 应返回 200，实际 ${r.status}`);
  }
  void login;
});

test('UI13：Demo 模式显示 TEST ONLY 标识', async (t) => {
  const { base } = await startDemo(t);
  const r = await fetch(`${base}/api/v1/status`);
  const body = await r.json();
  assert.equal(body.mode, 'test_only');
  assert.equal(body.testOnly, true);
  assert.equal(body.productionLocked, false);
});

test('UI14：Locked 模式不提供 Demo 身份', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-ui-locked-'));
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  const app = createApp({ committee: c, mode: 'production_locked' });
  const srv = await app.start();
  t.after(async () => {
    try { await srv.stop(); } catch { /* */ }
    try { c.close(); } catch { /* */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  const r = await fetch(`${srv.url}/api/v1/session`);
  const body = await r.json();
  assert.deepEqual(body.personas, []);

  // 静态页面仍可加载（Locked Shell）
  const page = await fetch(`${srv.url}/`);
  assert.equal(page.status, 200);
});

test('UI15：搜索结果不泄漏他人私有知识', async (t) => {
  const { base } = await startDemo(t);
  // organizer 登录
  const orgLogin = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ persona: 'organizer-demo' }),
  });
  const orgSid = orgLogin.headers.get('set-cookie').split(';')[0];

  // member-demo-b 登录
  const bLogin = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ persona: 'member-demo-b' }),
  });
  const bSid = bLogin.headers.get('set-cookie').split(';')[0];

  // organizer 能搜到自己的私有笔记
  const orgSearch = await (await fetch(`${base}/api/v1/knowledge/items?q=organizer`, {
    headers: { Cookie: orgSid },
  })).json();
  assert.ok(orgSearch.returned >= 1);

  // member-demo-b 搜不到
  const bSearch = await (await fetch(`${base}/api/v1/knowledge/items?q=organizer`, {
    headers: { Cookie: bSid },
  })).json();
  assert.equal(bSearch.returned, 0, '不得看到 organizer 的私有知识');
});

test('UI16：迁移接口明确未扫描', async (t) => {
  const { base } = await startDemo(t);
  const r = await fetch(`${base}/api/v1/migration/sources`);
  const body = await r.json();
  assert.equal(body.scanned, false);
  assert.equal(body.status, 'NOT SCANNED');
  assert.equal(body.importExecutorAvailable, false);
});

test('UI17：静态服务拒绝目录列表', async (t) => {
  const { base } = await startDemo(t);
  const r = await fetch(`${base}/assets/`);
  // 没有 index.html 的目录应返回 404，而不是列目录
  assert.equal(r.status, 404);
});

// Server 知识来源接口测试（POC-10）。
//
// 覆盖：会话要求、委员会必填、来源列表不含路径、CLI 状态、搜索、
// 提案列表、实例状态、就绪度，以及「生产模式无 __internal」依旧成立。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createApp } from '../../src/server/app.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

async function setup(t) {
  const dir = tmp(t, 'committee-sv10-');
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: {
      '欢迎.md': '# 欢迎\n正文 [[项目A]]',
      '03-Projects/项目A.md': '---\ntags: project\n---\n# 项目A\n内容',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{
        sourceId: 'obsidian-demo', vaultName: 'Demo Vault', displayName: '演示库',
        accessMode: 'agent_write', capabilities: {
          read: true, search: true, backlinks: true, create: true, append: true, update: true,
        },
      }],
      projects: [{ projectId: 'proj-a', displayName: '项目A', primarySourceId: 'obsidian-demo' }],
    },
  });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'demo-a', kind: 'agent', displayName: 'A' });
  const m = c.commands.grantMembership(root, {
    principalId: 'demo-a', committeeId: seed.committeeId,
  }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'demo-a', committeeId: seed.committeeId, membershipId: m,
    actions: ['knowledge.source.read', 'knowledge.document.read', 'knowledge.audit.read'],
    toolIds: [],
    resourceScope: {
      resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
      sourceIds: ['obsidian-demo'],
    },
    constraints: { maxRisk: 'low', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });

  const app = createApp({ committee: c, mode: 'test_only', demoPersonas: { 'demo-a': 'demo-a' } });
  const srv = await app.start();
  t.after(async () => {
    try { await srv.stop(); } catch { /* 已关 */ }
    try { c.close(); } catch { /* 已关 */ }
  });
  return { c, srv, base: srv.url, seed, dir, vault };
}

async function login(base) {
  const r = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ persona: 'demo-a' }),
  });
  const cookie = r.headers.get('set-cookie');
  const sid = cookie ? cookie.split(';')[0] : null;
  return { status: r.status, cookie, sid };
}

async function getJson(base, sid, urlPath) {
  const r = await fetch(`${base}${urlPath}`, { headers: { Cookie: sid } });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

test('SV10-1：未登录访问知识来源被拒绝', async (t) => {
  const { base } = await setup(t);
  const r = await fetch(`${base}/api/v1/knowledge/sources?committeeId=x`);
  assert.equal(r.status, 401);
});

test('SV10-2：缺少 committeeId 被拒绝', async (t) => {
  const { base } = await setup(t);
  const { sid } = await login(base);
  const r = await getJson(base, sid, '/api/v1/knowledge/sources');
  assert.equal(r.status, 400);
});

test('SV10-3：来源列表不含本机路径', async (t) => {
  const { base, seed } = await setup(t);
  const { sid } = await login(base);
  const r = await getJson(base, sid, `/api/v1/knowledge/sources?committeeId=${seed.committeeId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.sources.length, 1);
  assert.equal(r.body.sources[0].sourceId, 'obsidian-demo');
  const text = JSON.stringify(r.body);
  assert.equal(text.includes('C:\\\\'), false, '响应不得包含 Windows 绝对路径');
  assert.equal(text.includes('/fake/'), false, '响应不得包含 Vault 宿主路径');
  assert.equal(text.includes('hostPath'), false);
});

test('SV10-4：CLI 状态只返回聚合信息', async (t) => {
  const { base, seed } = await setup(t);
  const { sid } = await login(base);
  const r = await getJson(base, sid,
    `/api/v1/knowledge/obsidian/status?committeeId=${seed.committeeId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.cliAvailable, true);
  assert.equal(r.body.vaultCount, 1);
  assert.equal(JSON.stringify(r.body).includes('C:\\\\'), false);
});

test('SV10-5：Vault 列表只给名称', async (t) => {
  const { base, seed } = await setup(t);
  const { sid } = await login(base);
  const r = await getJson(base, sid,
    `/api/v1/knowledge/obsidian/vaults?committeeId=${seed.committeeId}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.vaults.map((v) => v.name), ['Demo Vault']);
  assert.equal('hostPath' in r.body.vaults[0], false);
});

test('SV10-6：搜索与读取文档', async (t) => {
  const { base, seed } = await setup(t);
  const { sid } = await login(base);
  const cid = seed.committeeId;

  const search = await getJson(base, sid,
    `/api/v1/knowledge/search?committeeId=${cid}&sourceId=obsidian-demo&query=${encodeURIComponent('项目A')}`);
  assert.equal(search.status, 200);
  assert.ok(search.body.results.length > 0);

  const doc = await getJson(base, sid,
    `/api/v1/knowledge/document?committeeId=${cid}&sourceId=obsidian-demo&path=${encodeURIComponent('欢迎.md')}`);
  assert.equal(doc.status, 200);
  assert.ok(doc.body.content.startsWith('# 欢迎'));
});

test('SV10-7：路径穿越参数被拒绝', async (t) => {
  const { base, seed } = await setup(t);
  const { sid } = await login(base);
  const r = await getJson(base, sid,
    `/api/v1/knowledge/document?committeeId=${seed.committeeId}&sourceId=obsidian-demo&path=${encodeURIComponent('../../etc/passwd')}`);
  assert.ok(r.status >= 400, `应被拒绝，实际 ${r.status}`);
});

test('SV10-8：项目与提案接口', async (t) => {
  const { base, seed } = await setup(t);
  const { sid } = await login(base);
  const cid = seed.committeeId;

  const projects = await getJson(base, sid, `/api/v1/knowledge/projects?committeeId=${cid}`);
  assert.equal(projects.status, 200);
  assert.equal(projects.body.projects[0].projectId, 'proj-a');

  const one = await getJson(base, sid, `/api/v1/knowledge/projects/proj-a?committeeId=${cid}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.projectId, 'proj-a');

  const proposals = await getJson(base, sid, `/api/v1/knowledge/proposals?committeeId=${cid}`);
  assert.equal(proposals.status, 200);
  assert.deepEqual(proposals.body.proposals, []);
});

test('SV10-9：实例状态不含路径', async (t) => {
  const { base } = await setup(t);
  const { sid } = await login(base);
  const r = await getJson(base, sid, '/api/v1/operations/instance');
  assert.equal(r.status, 200);
  assert.equal(typeof r.body.enabled, 'boolean');
  assert.ok(r.body.lock);
  assert.equal(JSON.stringify(r.body).includes('C:\\\\'), false);
});

test('SV10-10：就绪度返回 13 个维度，production 不为 ok', async (t) => {
  const { base } = await setup(t);
  const { sid } = await login(base);
  const r = await getJson(base, sid, '/api/v1/readiness');
  assert.equal(r.status, 200);
  const keys = Object.keys(r.body.dimensions);
  // POC-11 native_windows_sandbox_readiness + POC-12.1 agent_engine_readiness → 13 个维度
  assert.equal(keys.length, 13);
  assert.equal(r.body.dimensions.production_readiness.status, 'not_ready');
  assert.equal(r.body.productionReady, false);
  // 明确的阻塞维度必须如实出现
  assert.ok(r.body.blockingDimensions.includes('identity_readiness'));
  assert.ok(r.body.blockingDimensions.includes('governance_readiness'));
  // native sandbox：verified 则不得阻塞，未 verified 则必须阻塞（不允许「既没验证又不阻塞」）
  const sandboxDim = r.body.dimensions.native_windows_sandbox_readiness;
  const sandboxBlocked = r.body.blockingDimensions.includes('native_windows_sandbox_readiness');
  assert.equal(sandboxBlocked, sandboxDim.status !== 'ok',
    `native sandbox 状态=${sandboxDim.status} 但 blocking=${sandboxBlocked}`);
});

test('SV10-11：生产模式不暴露 __internal 且无知识来源', async (t) => {
  const dir = tmp(t, 'committee-sv10p-');
  const c = openCommittee({ file: path.join(dir, 'org.db'), instanceLock: false });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });
  assert.equal('__internal' in c, false);
  assert.equal(c.mode, MODES.PRODUCTION_LOCKED);
  // 生产模式没有来源时，就绪度应为 vault_not_registered 而不是假装可用
  const r = await c.readiness();
  assert.equal(r.dimensions.obsidian_vault_readiness.status, 'vault_not_registered');
  assert.equal(r.dimensions.production_readiness.status, 'not_ready');
});

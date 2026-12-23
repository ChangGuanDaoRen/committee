// 批量只读查询测试（POC-11）。
//
// 说明：官方 CLI 没有「一条命令跑多个子命令」的能力（实测 help），
// 因此「批量」= 调度器编排多个独立命令；每条命令仍单独校验 Vault/参数/权限。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getProjectContext, getDocumentsMetadata, resolveLinks,
  BATCH_LIMITS, BATCH_ERROR,
} from '../../src/knowledge/cli/obsidian-batch.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

// ===========================================================================
// 单元：批量编排
// ===========================================================================

test('BT1：项目上下文聚合多个来源（文档 + 搜索命中）', async () => {
  const calls = [];
  const service = {
    listDocuments: async ({ sourceId }) => {
      calls.push(['list', sourceId]);
      return [{ sourceId, path: 'a.md' }, { sourceId, path: 'b.md' }];
    },
    searchDocuments: async ({ sourceId, query }) => {
      calls.push(['search', sourceId, query]);
      return { results: [{ path: 'a.md' }] };
    },
  };
  const r = await getProjectContext({
    service, project: { projectId: 'p1', displayName: '项目1' },
    sourceIds: ['s1', 's2'], query: '关键词',
  });
  assert.equal(r.projectId, 'p1');
  assert.equal(r.sources.length, 2);
  assert.equal(r.documents.length, 4);
  assert.equal(r.matches.length, 2);
  assert.deepEqual(r.partialFailures, []);
});

test('BT2：单个来源失败不影响其他来源（部分失败上报）', async () => {
  const service = {
    listDocuments: async ({ sourceId }) => {
      if (sourceId === 'bad') { const e = new Error('x'); e.code = 'OBSIDIAN_VAULT_UNKNOWN'; throw e; }
      return [{ sourceId, path: 'ok.md' }];
    },
    searchDocuments: async () => ({ results: [] }),
  };
  const r = await getProjectContext({
    service, project: { projectId: 'p1' }, sourceIds: ['bad', 'good'], query: null,
  });
  assert.equal(r.documents.length, 1);
  assert.equal(r.partialFailures.length, 1);
  assert.equal(r.partialFailures[0].sourceId, 'bad');
  assert.equal(r.partialFailures[0].code, 'OBSIDIAN_VAULT_UNKNOWN');
});

test('BT3：没有可访问来源时返回空而不是报错', async () => {
  const r = await getProjectContext({
    service: {}, project: { projectId: 'p1' }, sourceIds: [],
  });
  assert.deepEqual(r.documents, []);
  assert.ok(r.note.includes('没有'));
});

test('BT4：批量数量有上限（超过拒绝）', async () => {
  const service = { getDocument: async () => ({}), getOutgoingLinks: async () => ({ results: [] }), getBacklinks: async () => ({ results: [] }) };
  const tooMany = Array.from({ length: BATCH_LIMITS.maxPathsPerCall + 1 }, (_, i) => `f${i}.md`);
  await assert.rejects(() => getDocumentsMetadata({ service, sourceId: 's1', paths: tooMany }),
    (e) => e.code === BATCH_ERROR.TOO_MANY);
  await assert.rejects(() => resolveLinks({ service, sourceId: 's1', paths: tooMany }),
    (e) => e.code === BATCH_ERROR.TOO_MANY);
});

test('BT5：元数据批量逐项独立失败', async () => {
  const service = {
    getDocument: async ({ path: p }) => {
      if (p === 'nope.md') { const e = new Error('no'); e.code = 'OBSIDIAN_DOCUMENT_MISSING'; throw e; }
      return { title: 'T', contentHash: 'h', bytes: 1, modifiedAt: null, properties: [] };
    },
  };
  const r = await getDocumentsMetadata({ service, sourceId: 's', paths: ['a.md', 'nope.md'] });
  assert.equal(r.documents.length, 2);
  assert.equal(r.documents[0].ok, true);
  assert.equal(r.documents[1].ok, false);
  assert.equal(r.documents[1].code, 'OBSIDIAN_DOCUMENT_MISSING');
});

test('BT6：链接批量返回出链与入链', async () => {
  const service = {
    getOutgoingLinks: async () => ({ results: [{ target: 'X', unresolved: false }] }),
    getBacklinks: async () => ({ results: [{ path: 'src.md' }] }),
  };
  const r = await resolveLinks({ service, sourceId: 's', paths: ['a.md'] });
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0].outgoing.length, 1);
  assert.equal(r.results[0].backlinks.length, 1);
});

// ===========================================================================
// 集成：经 openCommittee 门面 + 权限过滤
// ===========================================================================

async function setupCommittee(t) {
  const dir = tmpDir(t, 'committee-bt-');
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: {
      '欢迎.md': '# 欢迎\n[[项目A]]',
      '03-Projects/项目A.md': '---\ntags: project\n---\n# 项目A\n正文',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{
        sourceId: 'obsidian-demo', vaultName: 'Demo Vault', displayName: '演示库',
        accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true },
      }],
      projects: [{ projectId: 'proj-a', displayName: '项目A', primarySourceId: 'obsidian-demo' }],
    },
  });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId,
    membershipId: c.__internal.store.readSnapshot().memberships.find(
      (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
    ).membership_id,
    actions: ['knowledge.source.read', 'knowledge.document.read'],
    toolIds: [],
    resourceScope: {
      resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
      sourceIds: ['obsidian-demo'],
    },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });
  return { c, seed, root, fake, vault, committeeId: seed.committeeId };
}

test('BT7：门面 projectContext 经权限过滤', async (t) => {
  const { c, root, committeeId } = await setupCommittee(t);
  const r = await c.knowledgeSources.projectContext(root, {
    committeeId, projectId: 'proj-a', sourceIds: ['obsidian-demo'], query: '项目',
  });
  assert.equal(r.projectId, 'proj-a');
  assert.ok(r.documents.length >= 1);
  assert.ok(r.matches.length >= 1);
});

test('BT8：门面 documentsMetadata / resolveLinks', async (t) => {
  const { c, root, committeeId } = await setupCommittee(t);
  const meta = await c.knowledgeSources.documentsMetadata(root, {
    committeeId, sourceId: 'obsidian-demo', paths: ['欢迎.md', '03-Projects/项目A.md'],
  });
  assert.equal(meta.documents.length, 2);
  assert.ok(meta.documents.every((d) => d.ok === true));

  const links = await c.knowledgeSources.resolveLinks(root, {
    committeeId, sourceId: 'obsidian-demo', paths: ['欢迎.md'],
  });
  assert.equal(links.results.length, 1);
  assert.ok(links.results[0].outgoing.length >= 1);
});

test('BT9：门面 getMetrics 暴露调度指标且不含正文', async (t) => {
  const { c, root, committeeId } = await setupCommittee(t);
  await c.knowledgeSources.searchDocuments(root, {
    committeeId, sourceId: 'obsidian-demo', query: '项目',
  });
  const m = await c.knowledgeSources.getMetrics(root, { committeeId });
  assert.ok(m);
  assert.ok(m.requested >= 1);
  assert.ok('p95Ms' in m);
  assert.equal(JSON.stringify(m).includes('项目A'), false, '指标不得包含文档正文/标题');
});

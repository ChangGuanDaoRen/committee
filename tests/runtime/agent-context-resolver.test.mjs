import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openWorkStore } from '../../src/knowledge/work/work-store.mjs';
import { createWorkService } from '../../src/knowledge/work/work-service.mjs';
import { createAgentContextResolver } from '../../src/runtime/context/agent-context-resolver.mjs';

function setup(t, { sourceHash = 'h1', content = '# A', sourceDenied = false, readDenied = false, mandates = [{ mandate_id: 'm', grantee_principal_id: 'agent-1', status: 'active', revoked_at: null }] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-resolver-'));
  const store = openWorkStore({ file: path.join(dir, 'work.db') });
  const service = createWorkService({ store, getRunStatus: () => null });
  const work = service.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', objective: 'o', createdBy: 'principal:agent-1',
    allowedSourceIds: ['s1'],
  });
  service.setContextManifest({ workId: work.workId, sources: [{ sourceId: 's1', relativePath: 'a.md', contentHash: sourceHash }] });
  const resolver = createAgentContextResolver({
    orgStore: { readSnapshot: () => ({ revision: 7, memberships: [{ principal_id: 'agent-1', committee_id: 'c1', membership_id: 'm1', status: 'active' }], mandates }) },
    workService: service,
    knowledgeSourceService: { getDocument: async () => {
      if (readDenied) throw new Error('source read denied');
      return { content, contentHash: 'h1', bytes: Buffer.byteLength(content) };
    } },
    knowledgeGate: { authorize: () => ({ outcome: sourceDenied ? 'deny' : 'allow' }) },
    toolRegistry: { list: () => [{ toolId: 'knowledge.read', enabled: true }, { toolId: 'shell', enabled: true }] },
    authorizeTool: ({ tool }) => tool.toolId === 'knowledge.read',
    engineBuildHash: 'parent-build',
    budget: { maxWallClockMs: 1000 },
  });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { resolver, work, service };
}

test('CR1：Parent-owned Context 使用 Run/WorkPackage/Membership，不使用 caller metadata', async (t) => {
  const { resolver, work } = setup(t);
  const ctx = await resolver.resolve({ runId: 'r1', workId: work.workId, run: { runId: 'r1', principalId: 'agent-1', committeeId: 'c1', mandateIds: ['m'], policyVersion: 'v1', createdAt: new Date().toISOString() }, actorContext: { principalId: 'agent-1' } });
  assert.equal(ctx.principalId, 'agent-1');
  assert.equal(ctx.membershipId, 'm1');
  assert.deepEqual(ctx.allowedToolIds, ['knowledge.read']);
  assert.equal(ctx.engineBuildHash, 'parent-build');
  assert.equal(ctx.sources[0].verified, true);
  assert.match(ctx.contextSnapshotHash, /^[0-9a-f]{64}$/);
});

test('CR2：WorkPackage/Run Committee 不一致拒绝', async (t) => {
  const { resolver, work } = setup(t);
  await assert.rejects(() => resolver.resolve({ runId: 'r1', workId: work.workId, run: { runId: 'r1', principalId: 'agent-1', committeeId: 'c2', createdAt: new Date().toISOString() }, actorContext: { principalId: 'agent-1' } }), /同一 Committee/);
});

test('CR3：来源 Hash 不匹配拒绝（不静默使用新内容）', async (t) => {
  const { resolver, work } = setup(t, { sourceHash: 'old-hash', content: 'changed' });
  await assert.rejects(() => resolver.resolve({ runId: 'r1', workId: work.workId, run: { runId: 'r1', principalId: 'agent-1', committeeId: 'c1', createdAt: new Date().toISOString() }, actorContext: { principalId: 'agent-1' } }), /Hash 不一致/);
});

test('CR4：来源授权拒绝不能继续', async (t) => {
  const { resolver, work } = setup(t, { sourceDenied: true });
  await assert.rejects(() => resolver.resolve({ runId: 'r1', workId: work.workId, run: { runId: 'r1', principalId: 'agent-1', committeeId: 'c1', createdAt: new Date().toISOString() }, actorContext: { principalId: 'agent-1' } }), /Knowledge Policy Gate/);
});

test('CR5：Mandate 撤销后拒绝构建 Context', async (t) => {
  const { resolver, work } = setup(t, { mandates: [{ mandate_id: 'm', grantee_principal_id: 'agent-1', status: 'revoked', revoked_at: new Date().toISOString() }] });
  await assert.rejects(() => resolver.resolve({ runId: 'r1', workId: work.workId, run: { runId: 'r1', principalId: 'agent-1', committeeId: 'c1', mandateIds: ['m'], createdAt: new Date().toISOString() }, actorContext: { principalId: 'agent-1' } }), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Mandate/.test(e.message));
});

test('CR6：来源读取被拒绝 → RUNTIME_CONTEXT_SOURCE_DENIED', async (t) => {
  const { resolver, work } = setup(t, { readDenied: true });
  await assert.rejects(() => resolver.resolve({ runId: 'r1', workId: work.workId, run: { runId: 'r1', principalId: 'agent-1', committeeId: 'c1', mandateIds: ['m'], createdAt: new Date().toISOString() }, actorContext: { principalId: 'agent-1' } }), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_DENIED');
});

test('CR7：执行主体没有 Active Membership 拒绝', async (t) => {
  const { resolver, work } = setup(t);
  await assert.rejects(() => resolver.resolve({ runId: 'r1', workId: work.workId, run: { runId: 'r1', principalId: 'ghost', committeeId: 'c1', mandateIds: ['m'], createdAt: new Date().toISOString() }, actorContext: { principalId: 'ghost' } }), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Membership/.test(e.message));
});

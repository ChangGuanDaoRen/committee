import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openWorkStore } from '../../src/knowledge/work/work-store.mjs';
import { createWorkService } from '../../src/knowledge/work/work-service.mjs';
import { createAgentContextResolver } from '../../src/runtime/context/agent-context-resolver.mjs';

const BUILD_HASH = 'a'.repeat(64);

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

function mandateRow(over = {}) {
  return {
    mandate_id: 'md-1', grantee_principal_id: 'agent-1', committee_id: 'c1',
    status: 'active', revoked_at: null,
    actions_json: JSON.stringify(['runtime.run.start', 'knowledge.document.read']),
    resource_scope_json: JSON.stringify({ resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['s1'] }),
    valid_from: new Date(Date.now() - 60000).toISOString(),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    ...over,
  };
}

function setup(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-resolver-'));
  const store = openWorkStore({ file: path.join(dir, 'work.db') });
  const service = createWorkService({ store, getRunStatus: () => null });
  const work = service.createWorkPackage({
    projectId: 'p1', committeeId: opts.workCommittee ?? 'c1', title: 't', objective: 'o', createdBy: 'principal:agent-1',
    allowedSourceIds: opts.allowedSourceIds ?? ['s1'],
  });
  if (opts.manifest !== false) {
    const content = opts.content ?? '# A';
    const hash = opts.manifestHash ?? sha256(content);
    service.setContextManifest({ workId: work.workId, sources: [{ sourceId: opts.manifestSourceId ?? 's1', relativePath: 'a.md', contentHash: hash }] });
  }
  const memberships = opts.memberships ?? [{ principal_id: 'agent-1', committee_id: 'c1', membership_id: 'm1', status: 'active' }];
  const mandates = opts.mandates ?? [mandateRow()];
  const snapshot = { revision: 7, committees: [{ committee_id: 'c1', status: 'active' }], memberships, mandates };
  let actorAssert = opts.assertActorContext ?? null;
  const content = opts.content ?? '# A';
  const deps = {
    orgStore: { readSnapshot: () => snapshot },
    workService: opts.workService ?? service,
    knowledgeSourceService: opts.knowledgeSourceService === null ? null : (opts.knowledgeSourceService ?? {
      getDocument: async () => {
        if (opts.readDenied) throw new Error('source read denied');
        return { content, contentHash: opts.adapterHash ?? sha256(content), bytes: Buffer.byteLength(content) };
      },
    }),
    knowledgeGate: opts.knowledgeGate === null ? null : (opts.knowledgeGate ?? { authorize: () => ({ outcome: opts.sourceDenied ? 'deny' : 'allow', decisionId: 'dec-1' }) }),
    toolRegistry: opts.toolRegistry === null ? null : (opts.toolRegistry ?? { list: () => [{ toolId: 'knowledge.read', enabled: true }, { toolId: 'shell', enabled: true }] }),
    authorizeTool: opts.authorizeTool === null ? null : (opts.authorizeTool ?? (({ tool }) => tool.toolId === 'knowledge.read')),
    engineBuildHash: opts.engineBuildHash === undefined ? BUILD_HASH : opts.engineBuildHash,
    budget: opts.budget === undefined ? { maxWallClockMs: 1000 } : opts.budget,
    assertActorContext: actorAssert,
    now: () => Date.now(),
  };
  const resolver = createAgentContextResolver(deps);
  t.after(() => { try { store.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const run = {
    runId: 'r1', principalId: 'agent-1', membershipId: 'm1', committeeId: 'c1', adapterId: 'fake',
    mandateIds: ['md-1'], createdAt: new Date().toISOString(), requestText: 'task',
    originalMaxWallClockMs: 120000, originalDeadlineAt: Date.now() + 120000,
    ...(opts.run ?? {}),
  };
  const actor = opts.actorContext ?? { principalId: 'agent-1' };
  return { resolver, work, service, run, actor, deps };
}

function resolveWith(ctx, over = {}) {
  return ctx.resolver.resolve({ runId: 'r1', workId: ctx.work.workId, run: ctx.run, actorContext: ctx.actor, ...over });
}

test('CR1：Parent-owned Context 使用 Run/WorkPackage/Membership，并绑定不可变 Snapshot Hash', async (t) => {
  const ctx = setup(t);
  const out = await resolveWith(ctx);
  assert.equal(out.principalId, 'agent-1');
  assert.equal(out.membershipId, 'm1');
  assert.equal(out.committeeId, 'c1');
  assert.deepEqual(out.allowedToolIds, ['knowledge.read']);
  assert.equal(out.engineBuildHash, BUILD_HASH);
  assert.equal(out.sources[0].verified, true);
  assert.equal(out.sources[0].contentHash, sha256('# A'));
  assert.match(out.contextSnapshotHash, /^[0-9a-f]{64}$/);
  assert.equal(out.sourceVerification[0].decisionRef, 'dec-1');
  // Launch Context 深层只读
  assert.equal(Object.isFrozen(out), true);
  assert.equal(Object.isFrozen(out.sources), true);
  assert.equal(Object.isFrozen(out.sources[0]), true);
  assert.equal(Object.isFrozen(out.budget), true);
  assert.throws(() => { out.sources[0].content = 'tampered'; }, TypeError);
});

test('CR2：WorkPackage/Run Committee 不一致拒绝', async (t) => {
  const ctx = setup(t, { workCommittee: 'c2' });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /同一 Committee/.test(e.message));
});

test('CR3：来源内容与 Manifest Hash 不一致拒绝（不静默使用新版本）', async (t) => {
  const ctx = setup(t, { content: 'changed', manifestHash: sha256('# old') });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_CHANGED');
});

test('CR4：来源授权拒绝不能继续', async (t) => {
  const ctx = setup(t, { sourceDenied: true });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_DENIED');
});

test('CR5：Mandate 撤销后拒绝构建 Context', async (t) => {
  const ctx = setup(t, { mandates: [mandateRow({ status: 'revoked', revoked_at: new Date().toISOString() })] });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Mandate/.test(e.message));
});

test('CR6：来源读取被拒绝 → RUNTIME_CONTEXT_SOURCE_DENIED', async (t) => {
  const ctx = setup(t, { readDenied: true });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_DENIED');
});

test('CR7：执行主体没有 Active Membership 拒绝', async (t) => {
  const ctx = setup(t);
  await assert.rejects(() => ctx.resolver.resolve({
    runId: 'r1', workId: ctx.work.workId, actorContext: { principalId: 'ghost' },
    run: { ...ctx.run, principalId: 'ghost' },
  }), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Membership/.test(e.message));
});

test('CR8：Actor Principal 与 Run Principal 不一致拒绝', async (t) => {
  const ctx = setup(t);
  await assert.rejects(() => resolveWith(ctx, { actorContext: { principalId: 'attacker' } }),
    (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Principal 不一致/.test(e.message));
});

test('CR9：Run Membership 与当前有效 Membership 不一致拒绝', async (t) => {
  const ctx = setup(t, { run: { membershipId: 'm-old' } });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Membership 不一致/.test(e.message));
});

test('CR10：Mandate 不属于当前主体 / 不属于当前 Committee 拒绝', async (t) => {
  const other = setup(t, { mandates: [mandateRow({ grantee_principal_id: 'someone-else' })] });
  await assert.rejects(() => resolveWith(other), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /不属于执行主体/.test(e.message));
  const otherCommittee = setup(t, { mandates: [mandateRow({ committee_id: 'c-other' })] });
  await assert.rejects(() => resolveWith(otherCommittee), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Committee/.test(e.message));
});

test('CR11：Mandate 未覆盖所需 Action / Resource Scope 拒绝', async (t) => {
  const noAction = setup(t, { mandates: [mandateRow({ actions_json: JSON.stringify(['runtime.run.start']) })] });
  await assert.rejects(() => resolveWith(noAction), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /knowledge\.document\.read/.test(e.message));
  const noScope = setup(t, { mandates: [mandateRow({ resource_scope_json: JSON.stringify({ resourceTypes: ['committee'], resourceIds: [], dataDomains: [] }) })] });
  await assert.rejects(() => resolveWith(noScope), (e) => e.code === 'RUNTIME_CONTEXT_INVALID');
  const noMandate = setup(t, { run: { mandateIds: [] } });
  await assert.rejects(() => resolveWith(noMandate), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /Mandate/.test(e.message));
});

function withResolver(ctx, overrides) {
  return createAgentContextResolver({ ...ctx.deps, ...overrides });
}

test('CR12：Manifest 被篡改（Hash 与内容不一致）拒绝', async (t) => {
  const ctx = setup(t);
  const base = ctx.service;
  const original = base.getContextManifest(ctx.work.workId);
  const tampered = {
    getWorkPackage: (id) => base.getWorkPackage(id),
    getContextManifest: () => ({ ...original, sources: [{ ...original.sources[0], contentHash: sha256('tampered') }] }),
  };
  const resolver = withResolver(ctx, { workService: tampered });
  await assert.rejects(() => resolveWith({ ...ctx, resolver }), (e) => e.code === 'RUNTIME_CONTEXT_MANIFEST_INVALID');
});

test('CR13：Manifest 属于其他 WorkPackage 拒绝', async (t) => {
  const ctx = setup(t);
  const base = ctx.service;
  const original = base.getContextManifest(ctx.work.workId);
  const foreign = {
    getWorkPackage: (id) => base.getWorkPackage(id),
    getContextManifest: () => ({ ...original, workId: 'wkp-other' }),
  };
  const resolver = withResolver(ctx, { workService: foreign });
  await assert.rejects(() => resolveWith({ ...ctx, resolver }), (e) => e.code === 'RUNTIME_CONTEXT_MANIFEST_INVALID');
});

test('CR14：Source ID 不在 WorkPackage Allowed Source Scope 拒绝', async (t) => {
  const ctx = setup(t);
  const base = ctx.service;
  const narrowed = {
    getWorkPackage: (id) => ({ ...base.getWorkPackage(id), allowedSourceIds: ['s2'] }),
    getContextManifest: (id) => base.getContextManifest(id),
  };
  const resolver = withResolver(ctx, { workService: narrowed });
  await assert.rejects(() => resolveWith({ ...ctx, resolver }), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_DENIED');
});

test('CR15：Adapter 返回错误 Content Hash（与正文不符）拒绝', async (t) => {
  const ctx = setup(t, { adapterHash: 'b'.repeat(64) });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_UNVERIFIED');
});

test('CR16：Knowledge Gate 缺失 / Knowledge Source Service 缺失拒绝', async (t) => {
  const noGate = setup(t, { knowledgeGate: null });
  await assert.rejects(() => resolveWith(noGate), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_DENIED');
  const noSource = setup(t, { knowledgeSourceService: null });
  await assert.rejects(() => resolveWith(noSource), (e) => e.code === 'RUNTIME_CONTEXT_SOURCE_UNVERIFIED');
});

test('CR17：Tool Registry / Tool Authorization Provider 缺失拒绝（不降级为全允许）', async (t) => {
  const noRegistry = setup(t, { toolRegistry: null });
  await assert.rejects(() => resolveWith(noRegistry), (e) => e.code === 'RUNTIME_CONTEXT_TOOL_SCOPE_INVALID');
  const noAuth = setup(t, { authorizeTool: null });
  await assert.rejects(() => resolveWith(noAuth), (e) => e.code === 'RUNTIME_CONTEXT_TOOL_SCOPE_INVALID');
});

test('CR18：Engine Build Hash / Budget / Deadline 缺失或非法拒绝', async (t) => {
  const noBuild = setup(t, { engineBuildHash: null });
  await assert.rejects(() => resolveWith(noBuild), (e) => e.code === 'RUNTIME_CONTEXT_ENGINE_BUILD_MISSING');
  const badBudget = setup(t, { budget: { maxWallClockMs: NaN } });
  await assert.rejects(() => resolveWith(badBudget), (e) => e.code === 'RUNTIME_CONTEXT_BUDGET_INVALID');
  const noBudget = setup(t, { budget: null });
  await assert.rejects(() => resolveWith(noBudget), (e) => e.code === 'RUNTIME_CONTEXT_BUDGET_INVALID');
  const badDeadline = setup(t, { run: { createdAt: 'not-a-date' } });
  await assert.rejects(() => resolveWith(badDeadline), (e) => e.code === 'RUNTIME_CONTEXT_DEADLINE_INVALID');
  const expired = setup(t, { run: { createdAt: new Date(Date.now() - 3600000).toISOString(), originalDeadlineAt: Date.now() - 60000 } });
  await assert.rejects(() => resolveWith(expired), (e) => e.code === 'RUNTIME_CONTEXT_DEADLINE_INVALID');
});

test('CR19：伪造 ActorContext 被实例绑定校验拒绝', async (t) => {
  const ctx = setup(t, { assertActorContext: () => { throw new Error('ACTOR_CONTEXT_FORGED'); } });
  await assert.rejects(() => resolveWith(ctx), (e) => e.code === 'RUNTIME_CONTEXT_INVALID' && /可信上下文/.test(e.message));
});

test('CR20：调用者传入的 agentContext 不参与解析结果', async (t) => {
  const ctx = setup(t);
  const out = await ctx.resolver.resolve({
    runId: 'r1', workId: ctx.work.workId, run: ctx.run, actorContext: ctx.actor,
    metadata: { agentContext: { principalId: 'attacker', allowedToolIds: ['shell'], engineBuildHash: 'forged' } },
  });
  assert.equal(out.principalId, 'agent-1');
  assert.ok(!out.allowedToolIds.includes('shell'));
  assert.equal(out.engineBuildHash, BUILD_HASH);
});

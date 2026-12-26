// POC-12.8：Model Evidence 多事实源逐请求对账与 Tool Evidence 真结果绑定。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../../src/index.mjs';
import { createFakeObsidianCli, createFakeVault } from '../../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { createModelEvidenceCollector } from '../../../src/knowledge/work/evidence-reconciliation.mjs';
import { createUsageLedger } from '../../../src/runtime/model/usage-ledger.mjs';
import { createModelBroker } from '../../../src/runtime/model/model-broker.mjs';
import { openAgentSessionStore } from '../../../src/agent-engine/index.mjs';
import { normalizeModelResponse } from '../../../src/agent-engine/index.mjs';

const DOC_PATH = 'notes/a.md';
const DOC_CONTENT = '# A\n内容';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-src-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function setup(t) {
  const dir = tmp(t);
  const vault = createFakeVault({ name: 'Vault A', files: { [DOC_PATH]: DOC_CONTENT } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{ sourceId: 'vault-a', vaultName: 'Vault A', displayName: '合成库', accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true } }],
      projects: [{ projectId: 'p1', displayName: '项目一', primarySourceId: 'vault-a' }],
    },
    processSandbox: { enabled: true, runRoot: path.join(dir, 'sandbox-runs'), providerId: 'fake-model', timeoutMs: 60000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.list', args: { sourceId: 'vault-a' } }) },
      { text: JSON.stringify({ type: 'final', text: 'done' }) },
    ] }],
  });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const m = c.__internal.store.readSnapshot().memberships.find((x) => x.principal_id === seed.rootPrincipal && x.status === 'active');
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: m.membership_id,
    actions: ['knowledge.source.read', 'knowledge.document.read', 'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
      'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read', 'runtime.run.inspect'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(Date.now()).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
  });
  const work = c.workPackages.create(root, {
    committeeId: seed.committeeId, projectId: 'p1', title: 'reconcile', allowedSourceIds: ['vault-a'],
    acceptanceCriteria: [
      { criterionId: 'ac-art', description: 'artifact', verificationKind: 'artifact_exists', required: true },
      { criterionId: 'ac-tool', description: 'tool', verificationKind: 'tool_invocation_evidence', required: true },
    ],
  });
  const doc = await c.knowledgeSources.getDocument(root, { committeeId: seed.committeeId, sourceId: 'vault-a', path: DOC_PATH });
  c.workPackages.setContext(root, { committeeId: seed.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-a', relativePath: DOC_PATH, contentHash: doc.contentHash, title: doc.title }] });
  c.workPackages.prepare(root, { committeeId: seed.committeeId, workId: work.workId });
  const run = await c.runtime.startRun({ actorContext: root, runRequestId: 'reconcile-1', adapterId: 'controlled-worker', text: 'reconcile', riskLevel: 'low' });
  assert.equal(run.status, 'completed');
  c.workPackages.linkRun(root, { committeeId: seed.committeeId, workId: work.workId, runId: run.runId });
  const arts = c.runtime.collectArtifacts({ actorContext: root, runId: run.runId });
  if (arts[0]) c.workPackages.linkArtifact(root, { committeeId: seed.committeeId, workId: work.workId, artifactId: arts[0].artifactId });
  return { c, dir, root, seed, work, run, committeeId: seed.committeeId };
}

async function finalize(env) {
  return env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: env.work.workId });
}

test('MSR1：真实 Run 的 Ledger 与 Model Turn 逐请求一致，Provider 身份可追溯', async (t) => {
  const env = await setup(t);
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'available', JSON.stringify(ev.snapshot.problems));
  assert.equal(ev.snapshot.modelEvidenceAvailable, true);
  assert.ok(ev.snapshot.modelRequests.length > 0);
  for (const mr of ev.snapshot.modelRequests) {
    assert.equal(mr.provider, 'fake-model');
    assert.equal(mr.providerVerified, true);
    assert.equal(mr.consistent, true);
  }
  assert.ok(ev.snapshot.toolInvocations.length > 0);
  const inv = ev.snapshot.toolInvocations[0];
  assert.equal(typeof inv.resultHash, 'string');
  assert.match(inv.resultHash, /^[0-9a-f]{64}$/);
  assert.match(inv.resultRef, /^tool-result:/);
  assert.equal('result' in inv, false, 'Evidence 不得暴露原始结果正文');
});

test('MSR2：Ledger 有请求而 Model Turn 缺失 → conflict，拒绝 Review', async (t) => {
  const env = await setup(t);
  const ledgerFile = path.join(env.dir, 'model-usage', `${env.run.runId}.json`);
  const snap = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  const id = 'mreq-ghost-1';
  snap.attempts.push({ requestId: id, phase: 'settled', outcome: 'settled' });
  snap.settled.push(id);
  fs.writeFileSync(ledgerFile, JSON.stringify(snap));
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict');
  assert.ok(ev.snapshot.problems.some((p) => p.includes('LEDGER_WITHOUT_MODEL_TURN')));
  await assert.rejects(() => env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: env.work.workId }),
    (e) => e.code === 'WORK_EVIDENCE_INVALID');
});

test('MSR3：Model Turn 有请求而 Ledger 缺失 → conflict', async (t) => {
  const env = await setup(t);
  const reqId = env.c.__internal.agentSessionStore.listModelTurns(`session-${env.run.runId}`)[0].requestId;
  const ledgerFile = path.join(env.dir, 'model-usage', `${env.run.runId}.json`);
  const snap = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  snap.attempts = snap.attempts.filter((a) => a.requestId !== reqId);
  snap.settled = snap.settled.filter((x) => x !== reqId);
  snap.dispatchStarted = snap.dispatchStarted.filter((x) => x !== reqId);
  snap.reservations = snap.reservations.filter((x) => x.requestId !== reqId);
  snap.settlements = (snap.settlements ?? []).filter((x) => x.requestId !== reqId);
  if (snap.requestProviders) delete snap.requestProviders[reqId];
  fs.writeFileSync(ledgerFile, JSON.stringify(snap));
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict');
  assert.ok(ev.snapshot.problems.some((p) => p.includes('MODEL_TURN_WITHOUT_LEDGER')));
});

test('MSR4：Ledger UNKNOWN 与 Model Turn settled 冲突 → 拒绝 Review', async (t) => {
  const env = await setup(t);
  const ledgerFile = path.join(env.dir, 'model-usage', `${env.run.runId}.json`);
  const snap = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  const ids = env.c.__internal.agentSessionStore.listModelTurns(`session-${env.run.runId}`).map((t) => t.requestId);
  snap.attempts = ids.map((requestId) => ({ requestId, phase: 'dispatch_started', outcome: 'unknown' }));
  fs.writeFileSync(ledgerFile, JSON.stringify(snap));
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict', JSON.stringify(ev.snapshot.problems));
  assert.ok(ev.snapshot.problems.some((p) => p.includes('LEDGER_UNKNOWN_TURN_SETTLED')), JSON.stringify(ev.snapshot.problems));
});

test('MSR5：Provider 不一致 → conflict', async (t) => {
  const env = await setup(t);
  const raw = env.c.__internal.agentSessionStore.__rawDatabaseForTests;
  raw.exec("UPDATE agent_model_turn SET provider_id='evil-provider' WHERE session_id='session-" + env.run.runId + "'");
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict');
  assert.ok(ev.snapshot.problems.some((p) => p.includes('PROVIDER_MISMATCH')));
});

test('MSR6：Ledger 不可读 → unavailable，不伪装空数组', async (t) => {
  const env = await setup(t);
  fs.writeFileSync(path.join(env.dir, 'model-usage', `${env.run.runId}.json`), '{not-json');
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'unavailable');
  assert.equal(ev.snapshot.modelEvidenceAvailable, false);
  assert.equal(ev.snapshot.modelRequests.length, 0, '不可用时不产生空请求事实');
  await assert.rejects(() => env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: env.work.workId }),
    (e) => e.code === 'WORK_EVIDENCE_INVALID');
});

test('MSR7：Tool Result 正文改变 → Result Hash 与 Evidence Hash 改变；Permit/授权事实入 Hash', async (t) => {
  const env = await setup(t);
  const ev1 = await finalize(env);
  const tj = env.c.__internal.journal.__rawDatabaseForTests;
  const inv = env.c.__internal.journal.listAllInvocations().find((x) => String(x.invocationId).startsWith(`inv-${env.run.runId}-`));
  assert.ok(inv);
  const h1 = inv.resultHash;
  tj.exec(`UPDATE tool_journal_invocation SET result_json='{"changed":true}' WHERE invocation_id='${inv.invocationId}'`);
  const ev2 = await finalize(env);
  const inv2 = env.c.__internal.journal.listAllInvocations().find((x) => x.invocationId === inv.invocationId);
  assert.notEqual(inv2.resultHash, h1, '真实结果正文变化必须改变 Result Hash');
  assert.notEqual(ev2.evidenceHash, ev1.evidenceHash);
  tj.exec(`UPDATE tool_journal_invocation SET permit_id='permit-after' WHERE invocation_id='${inv.invocationId}'`);
  const ev3 = await finalize(env);
  assert.notEqual(ev3.evidenceHash, ev2.evidenceHash);
  tj.exec(`UPDATE tool_journal_invocation SET permit_consumed=0 WHERE invocation_id='${inv.invocationId}'`);
  const ev4 = await finalize(env);
  assert.notEqual(ev4.evidenceHash, ev3.evidenceHash);
});

test('MSR8：Agent Event 不可读 → unavailable；Event 单边/重复/非法 Request ID → conflict', () => {
  const base = {
    loadLedger: () => ({ status: 'missing', snapshot: null }),
    listModelTurns: () => [],
    expectedProviderId: () => null,
  };
  const eventDown = createModelEvidenceCollector({ ...base, listEvents: () => { throw new Error('events db closed'); } });
  const down = eventDown.collect({ runId: 'r1' });
  assert.equal(down.status, 'unavailable');
  assert.equal(down.available, false);
  assert.ok(down.unavailableSources.includes('events'));

  const eventOnly = createModelEvidenceCollector({ ...base, listEvents: () => [{ eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-ghost' } }] });
  const only = eventOnly.collect({ runId: 'r1' });
  assert.equal(only.status, 'conflict');
  assert.ok(only.conflicts.some((c) => c.flag === 'EVENT_WITHOUT_LEDGER_OR_MODEL_TURN' && c.requestId === 'req-ghost'));

  const dup = createModelEvidenceCollector({ ...base, listEvents: () => [
    { eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-1' } },
    { eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-1' } },
    { eventType: 'AgentModelRequestDispatched', payload: { requestId: '' } },
  ] });
  const d = dup.collect({ runId: 'r1' });
  assert.ok(d.conflicts.some((c) => c.flag === 'EVENT_DUPLICATE_REQUEST_ID'));
  assert.ok(d.conflicts.some((c) => c.flag === 'EVENT_INVALID_REQUEST_ID'));
});

test('MSR9：多请求 Usage 逐请求对账；篡改任一请求 Usage 或 Ledger 累计数均冲突', () => {
  const now = Date.now();
  const ledger = createUsageLedger({
    budget: { maxModelRequests: 5, maxInputTokens: 100, maxOutputTokens: 100, maxTotalTokens: 200, maxWallClockMs: 60000, maxOutputBytes: 1024, maxArtifactBytes: 1024, maxToolInvocations: 5, maxConcurrentRuns: 1 },
    startedAt: now, deadlineAt: now + 60000, now: () => now,
  });
  ledger.reserve({ requestId: 'req-1', inputTokens: 10, maxOutputTokens: 20 });
  ledger.markDispatchStarted('req-1', { providerId: 'p1' });
  ledger.settle('req-1', { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, { providerId: 'p1', usageSource: 'provider_reported' });
  ledger.reserve({ requestId: 'req-2', inputTokens: 20, maxOutputTokens: 30 });
  ledger.markDispatchStarted('req-2', { providerId: 'p1' });
  ledger.settle('req-2', { inputTokens: 20, outputTokens: 7, totalTokens: 27 }, { providerId: 'p1', usageSource: 'estimated' });
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.settlements.length, 2);
  const turns = [
    { requestId: 'req-1', sessionId: 'session-r1', turn: 1, state: 'settled', providerId: 'p1', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    { requestId: 'req-2', sessionId: 'session-r1', turn: 2, state: 'settled', providerId: 'p1', usage: { inputTokens: 20, outputTokens: 7, totalTokens: 27 } },
  ];
  const events = [
    { eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-1' } },
    { eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-2' } },
  ];
  const mk = (snap, t, ev = events) => createModelEvidenceCollector({
    loadLedger: () => ({ status: 'ok', snapshot: snap }),
    listModelTurns: () => t, listEvents: () => ev, expectedProviderId: () => 'p1',
  }).collect({ runId: 'r1' });

  const ok = mk(snapshot, turns);
  assert.equal(ok.status, 'consistent');
  assert.equal(ok.records.length, 2);
  assert.equal(ok.records.find((r) => r.requestId === 'req-1').ledgerUsageSource, 'provider_reported');
  assert.equal(ok.records.find((r) => r.requestId === 'req-2').ledgerUsageSource, 'estimated');

  const badTurn = turns.map((t) => t.requestId === 'req-2' ? { ...t, usage: { ...t.usage, outputTokens: 8 } } : t);
  const c1 = mk(snapshot, badTurn);
  assert.equal(c1.status, 'conflict');
  assert.ok(c1.conflicts.some((c) => c.flag === 'USAGE_MISMATCH' && c.requestId === 'req-2'));

  const badTotal = { ...snapshot, inputTokens: 31 };
  const c2 = mk(badTotal, turns);
  assert.equal(c2.status, 'conflict');
  assert.ok(c2.conflicts.some((c) => c.flag === 'LEDGER_TOTAL_USAGE_MISMATCH'));

  const badSettlement = { ...snapshot, settlements: snapshot.settlements.map((x) => x.requestId === 'req-1' ? { ...x, usage: { ...x.usage, inputTokens: 11 } } : x) };
  const c3 = mk(badSettlement, turns);
  assert.equal(c3.status, 'conflict');
  assert.ok(c3.conflicts.some((c) => c.flag === 'USAGE_MISMATCH' && c.requestId === 'req-1'));
});

test('MSR10：历史 v1 Ledger 无请求级 Usage 证据 → fail-closed（HISTORICAL_USAGE_UNAVAILABLE）', () => {
  const now = Date.now();
  const ledger = createUsageLedger({
    budget: { maxModelRequests: 2, maxInputTokens: 100, maxOutputTokens: 100, maxTotalTokens: 200, maxWallClockMs: 60000, maxOutputBytes: 1024, maxArtifactBytes: 1024, maxToolInvocations: 5, maxConcurrentRuns: 1 },
    startedAt: now, deadlineAt: now + 60000, now: () => now,
  });
  ledger.reserve({ requestId: 'req-1', inputTokens: 10, maxOutputTokens: 20 });
  ledger.markDispatchStarted('req-1', { providerId: 'p1' });
  ledger.settle('req-1', { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, { providerId: 'p1', usageSource: 'provider_reported' });
  const v2 = ledger.snapshot();
  const v1 = { ...v2, version: 1 };
  delete v1.settlements; delete v1.requestProviders; delete v1.settlementsAvailable;
  const restored = createUsageLedger({ budget: v2.budget, snapshot: v1 });
  assert.equal(restored.status().settlementsAvailable, false, 'v1 可恢复预算状态但无请求级证据');
  const c = createModelEvidenceCollector({
    loadLedger: () => ({ status: 'ok', snapshot: v1 }),
    listModelTurns: () => [{ requestId: 'req-1', sessionId: 'session-r1', turn: 1, state: 'settled', providerId: 'p1', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }],
    listEvents: () => [{ eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-1' } }],
    expectedProviderId: () => 'p1',
  }).collect({ runId: 'r1' });
  assert.equal(c.status, 'conflict');
  assert.ok(c.conflicts.some((x) => x.flag === 'HISTORICAL_USAGE_UNAVAILABLE'));
});

test('MSR11：多 Provider 按 Request ID 绑定；篡改任一 Provider 或绑定映射均冲突', async (t) => {
  const dir = tmp(t);
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  t.after(() => { try { store.close(); } catch {} });
  const now = Date.now();
  let snapshot = null;
  const parentMap = new Map();
  const providers = new Map([
    ['p1', { generate: async () => ({ text: JSON.stringify({ type: 'final', text: 'one' }), usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, finishReason: 'stop' }) }],
    ['p2', { generate: async () => ({ text: JSON.stringify({ type: 'final', text: 'two' }), usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 }, finishReason: 'stop' }) }],
  ]);
  const registry = {
    resolve: (id) => {
      if (!providers.has(id)) throw Object.assign(new Error('not found'), { code: 'MODEL_PROVIDER_NOT_FOUND' });
      return { provider: providers.get(id), providerId: id };
    },
    list: () => [...providers.keys()],
  };
  const broker = createModelBroker({
    registry,
    getRun: () => ({ status: 'running', createdAt: new Date(now).toISOString(), originalDeadlineAt: now + 60000 }),
    allowedProviderIds: ['p1', 'p2'],
    defaultBudget: { maxWallClockMs: 60000 },
    loadLedger: () => (snapshot ? { status: 'ok', snapshot } : { status: 'missing', snapshot: null }),
    saveLedger: (runId, snap) => { snapshot = snap; },
    onRequestProvider: ({ runId, requestId, providerId }) => parentMap.set(`${runId}::${requestId}`, providerId),
    now: () => now,
  });
  const r1 = await broker.handleRequest({ runId: 'r-multi', payload: { providerId: 'p1', requestId: 'req-1', messages: [{ role: 'user', content: 'a' }], maxOutputTokens: 16 } });
  const r2 = await broker.handleRequest({ runId: 'r-multi', payload: { providerId: 'p2', requestId: 'req-2', messages: [{ role: 'user', content: 'b' }], maxOutputTokens: 16 } });
  assert.equal(r1.ok, true); assert.equal(r2.ok, true);
  assert.equal(r1.response.providerId, 'p1'); assert.equal(r2.response.providerId, 'p2');
  assert.equal(parentMap.get('r-multi::req-1'), 'p1');
  assert.equal(parentMap.get('r-multi::req-2'), 'p2');
  assert.equal(normalizeModelResponse({ text: 'x', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, usageConfidence: 'estimated' }).usageConfidence, 'estimated');
  assert.equal(normalizeModelResponse({ text: 'x', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, usageConfidence: 'provider_reported' }).usage.source, 'provider_reported');

  store.upsertSession({ sessionId: 'session-r-multi', agentPrincipalId: 'p', committeeId: 'c', status: 'active', createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() });
  store.upsertModelTurn({ requestId: 'req-1', sessionId: 'session-r-multi', runId: 'r-multi', turn: 1, state: 'settled', providerId: 'p1', usage: r1.response.usage });
  store.upsertModelTurn({ requestId: 'req-2', sessionId: 'session-r-multi', runId: 'r-multi', turn: 2, state: 'settled', providerId: 'p2', usage: r2.response.usage });
  const events = [
    { eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-1' } },
    { eventType: 'AgentModelRequestDispatched', payload: { requestId: 'req-2' } },
  ];
  const collector = createModelEvidenceCollector({
    loadLedger: () => ({ status: 'ok', snapshot }),
    listModelTurns: (sid) => store.listModelTurns(sid),
    listEvents: () => events,
    expectedProviderId: (runId, requestId) => parentMap.get(`${runId}::${requestId}`) ?? null,
  });
  const ok = collector.collect({ runId: 'r-multi', sessionId: 'session-r-multi' });
  assert.equal(ok.status, 'consistent', JSON.stringify(ok.conflicts));
  const byId = Object.fromEntries(ok.records.map((r) => [r.requestId, r]));
  assert.equal(byId['req-1'].providerId, 'p1');
  assert.equal(byId['req-2'].providerId, 'p2');
  assert.equal(byId['req-1'].providerVerified, true);
  assert.equal(byId['req-2'].providerVerified, true);

  // 篡改 Model Turn Provider → 冲突
  store.__rawDatabaseForTests.exec("UPDATE agent_model_turn SET provider_id='p1' WHERE request_id='req-2'");
  const bad = collector.collect({ runId: 'r-multi', sessionId: 'session-r-multi' });
  assert.equal(bad.status, 'conflict');
  assert.ok(bad.conflicts.some((c) => c.flag === 'PROVIDER_MISMATCH' && c.requestId === 'req-2'));
});

test('MSR12：多 Run 状态单调聚合（available + no_requests 保持 available；conflict/unavailable 整体降级）', async (t) => {
  const env = await setup(t);
  const ev1 = await finalize(env);
  const run2 = await env.c.runtime.startRun({ actorContext: env.root, runRequestId: 'reconcile-2', adapterId: 'fake', text: 'no model request' });
  assert.equal(run2.status, 'completed');
  env.c.workPackages.linkRun(env.root, { committeeId: env.committeeId, workId: env.work.workId, runId: run2.runId });
  const ev2 = await finalize(env);
  assert.equal(ev2.snapshot.modelEvidenceStatus, 'available', JSON.stringify(ev2.snapshot.problems));
  assert.equal(ev2.snapshot.modelReconciliations.length, 2);
  const byRun = Object.fromEntries(ev2.snapshot.modelReconciliations.map((x) => [x.runId, x]));
  assert.equal(byRun[env.run.runId].status, 'consistent');
  assert.equal(byRun[run2.runId].status, 'no_requests');
  assert.notEqual(ev2.evidenceHash, ev1.evidenceHash, 'Digest 覆盖全部 Run 对账结果');

  // 任一 Run 冲突 → 整体 conflict
  const raw = env.c.__internal.agentSessionStore.__rawDatabaseForTests;
  raw.exec("UPDATE agent_model_turn SET provider_id='evil' WHERE session_id='session-" + env.run.runId + "'");
  const conflictEv = await finalize(env);
  assert.equal(conflictEv.snapshot.modelEvidenceStatus, 'conflict');
  assert.ok(conflictEv.snapshot.problems.some((p) => p.includes('MODEL_RECONCILE_CONFLICT')));

  // 任一 Run Ledger 不可读 → 整体 unavailable（即使另一个 Run 正常）
  raw.exec("UPDATE agent_model_turn SET provider_id='fake-model' WHERE session_id='session-" + env.run.runId + "'");
  fs.writeFileSync(path.join(env.dir, 'model-usage', `${run2.runId}.json`), '{not-json');
  const unavailableEv = await finalize(env);
  assert.equal(unavailableEv.snapshot.modelEvidenceStatus, 'unavailable');
  assert.ok(unavailableEv.snapshot.problems.some((p) => p.startsWith('MODEL_EVIDENCE_UNAVAILABLE')));
  assert.equal(unavailableEv.snapshot.modelEvidenceAvailable, false);
});

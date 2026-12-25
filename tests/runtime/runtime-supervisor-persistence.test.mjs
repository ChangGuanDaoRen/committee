import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-persist-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  return { dir, c, seed };
}
async function authorize(c, seed) {
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const mem = c.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed.rootPrincipal && m.status === 'active');
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: mem.membership_id,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.inspect', 'runtime.run.result.read', 'runtime.run.artifact.read'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  return root;
}

test('SP1：request 立即返回 requested，observation 持久化 pending', async (t) => {
  const { c, seed } = setup(t); const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'sp-1', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  assert.equal(req.status, 'requested');
  const obs = c.__internal.runStore.getObservation(req.runId);
  assert.equal(obs.phase, 'requested');
  assert.equal(obs.dispatchState, 'pending');
});

test('SP2：dispatch 返回 accepted；后台可观察并最终 completed', async (t) => {
  const { c, seed } = setup(t); const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'sp-2', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  const d = await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  assert.equal(d.status, 'accepted');
  const duplicate = await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  assert.equal(duplicate.runId, d.runId);
  assert.equal(c.__internal.adapterRegistry.get('fake').adapter.__runsForTests?.().size ?? 1, 1);
  const first = await c.runtimeExecution.supervisor.inspectRun({ runId: req.runId });
  assert.ok(first.observation);
  const finished = await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId });
  assert.equal(finished.status, 'completed');
  const obs = c.__internal.runStore.getObservation(req.runId);
  assert.equal(obs.phase, 'completed');
  assert.equal(obs.eventCursor > 0, true);
});

test('SP3：DispatchStarted 后重启不得自动重派发，转 outcome_unknown', async (t) => {
  const { c, seed } = setup(t); const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'sp-3', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  // 模拟已经写出 DispatchStarted 但进程在 Adapter 启动前崩溃
  c.__internal.runStore.appendEvent({ runId: req.runId, eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} });
  c.__internal.runStore.upsertObservation(req.runId, { phase: 'dispatching', dispatchState: 'dispatch_started', lastObservedAt: new Date().toISOString() });
  const r = await c.runtimeExecution.supervisor.reconcileRun();
  const action = r.actions.find((a) => a.runId === req.runId);
  assert.equal(action.action, 'quarantine_unknown');
  assert.equal(action.safeToRedispatch, false);
  assert.equal(c.__internal.runStore.getRun(req.runId).status, 'outcome_unknown');
});

test('SP4：并发请求超过 maxConcurrentRuns 被拒绝', async (t) => {
  const { c, seed } = setup(t); const root = await authorize(c, seed);
  await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'sp-4a', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  await assert.rejects(() => c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'sp-4b', adapterId: 'fake', text: 'x', riskLevel: 'low' }),
    (e) => e.code === 'RUNTIME_CONCURRENCY_LIMIT');
});

test('SP5：相同 Request ID 并发只创建一个 Run；不同 Fingerprint 拒绝', async (t) => {
  const { c, seed } = setup(t); const root = await authorize(c, seed);
  const params = { actorContext: root, runRequestId: 'sp-5', adapterId: 'fake', text: 'same', riskLevel: 'low' };
  const [a, b] = await Promise.all([c.runtimeExecution.supervisor.requestRun(params), c.runtimeExecution.supervisor.requestRun(params)]);
  assert.equal(a.runId, b.runId);
  assert.equal(c.__internal.runStore.listRuns().filter((r) => r.requestId === 'sp-5').length, 1);
  await assert.rejects(() => c.runtimeExecution.supervisor.requestRun({ ...params, text: 'different' }), (e) => e.code === 'RUNTIME_RUN_IDEMPOTENCY_CONFLICT');
});

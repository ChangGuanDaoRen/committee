// POC-12.5：Dispatch Outbox 不变量（fail-closed）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

function setup(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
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

function fakeRuns(c) { return c.__internal.adapterRegistry.get('fake').adapter.__runsForTests(); }

test('OB1：Outbox 缺失 → 拒绝派发，不启动 Adapter', async (t) => {
  const { c, seed } = setup(t, 'ob-missing-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-1', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  const raw = c.__internal.runStore.__rawDatabaseForTests;
  raw.exec(`DELETE FROM run_outbox WHERE run_id = '${req.runId}'`);
  await assert.rejects(() => c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId }),
    (e) => e.code === 'RUNTIME_OUTBOX_MISSING');
  assert.equal(fakeRuns(c).size, 0);
  assert.equal(c.__internal.runStore.getRun(req.runId).status, 'failed');
});

test('OB2：Outbox Adapter 与 Run 不一致 → 拒绝派发', async (t) => {
  const { c, seed } = setup(t, 'ob-adapter-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-2', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  c.__internal.runStore.__rawDatabaseForTests.exec(`UPDATE run_outbox SET adapter_id = 'other' WHERE run_id = '${req.runId}'`);
  await assert.rejects(() => c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId }),
    (e) => e.code === 'RUNTIME_OUTBOX_MISMATCH');
  assert.equal(fakeRuns(c).size, 0);
});

test('OB3：Outbox Fingerprint 与 Run 不一致 → 拒绝派发', async (t) => {
  const { c, seed } = setup(t, 'ob-fp-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-3', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  c.__internal.runStore.__rawDatabaseForTests.exec(`UPDATE run_outbox SET request_fingerprint = 'forged' WHERE run_id = '${req.runId}'`);
  await assert.rejects(() => c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId }),
    (e) => e.code === 'RUNTIME_OUTBOX_MISMATCH');
  assert.equal(fakeRuns(c).size, 0);
});

test('OB4：Outbox 重复 → 拒绝派发（即使数据库约束被绕过）', async (t) => {
  const { c, seed } = setup(t, 'ob-dup-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-4', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  const raw = c.__internal.runStore.__rawDatabaseForTests;
  raw.exec('DROP INDEX idx_run_outbox_run_unique');
  raw.run(`INSERT INTO run_outbox (command_id, run_id, adapter_id, payload_json, state, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`, 'disp-dup', req.runId, 'fake', '{}', new Date().toISOString(), new Date().toISOString());
  await assert.rejects(() => c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId }),
    (e) => e.code === 'RUNTIME_OUTBOX_DUPLICATE');
  assert.equal(fakeRuns(c).size, 0);
});

test('OB5：Outbox 已被其他 Dispatcher Claim → 拒绝派发，不启动第二个 Worker', async (t) => {
  const { c, seed } = setup(t, 'ob-claimed-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-5', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  const outbox = c.__internal.runStore.listOutboxForRun(req.runId)[0];
  const claimed = c.__internal.runStore.claimOutbox({ commandId: outbox.commandId, leaseMs: 60000, claimedBy: 'other-dispatcher' });
  assert.ok(claimed);
  await assert.rejects(() => c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId }),
    (e) => e.code === 'RUNTIME_OUTBOX_CLAIM_CONFLICT');
  assert.equal(fakeRuns(c).size, 0);
});

test('OB6：DispatchStarted 已存在 → 不得重派发，转 outcome_unknown', async (t) => {
  const { c, seed } = setup(t, 'ob-started-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-6', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  c.__internal.runStore.appendEvent({ runId: req.runId, eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} });
  await assert.rejects(() => c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId }),
    (e) => e.code === 'RUNTIME_OUTCOME_UNKNOWN');
  assert.equal(fakeRuns(c).size, 0);
  assert.equal(c.__internal.runStore.getRun(req.runId).status, 'outcome_unknown');
});

test('OB7：Claim 后崩溃（重启）→ 不自动重派发，旧 Lease 过期也不启动第二个 Worker', async (t) => {
  const { c, seed, dir } = setup(t, 'ob-crash-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-7', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  const outbox = c.__internal.runStore.listOutboxForRun(req.runId)[0];
  c.__internal.runStore.claimOutbox({ commandId: outbox.commandId, leaseMs: 1, claimedBy: 'dead-dispatcher' });
  // 模拟重启：重新打开 Committee 实例（同一数据目录）
  c.close();
  const c2 = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c2.close(); } catch { /* ignore */ } });
  const root2 = await c2.authenticator.authenticate({ principalId: seed.rootPrincipal });
  await assert.rejects(() => c2.runtimeExecution.supervisor.dispatchRun({ runId: req.runId }),
    (e) => e.code === 'RUNTIME_OUTBOX_CLAIM_CONFLICT');
  assert.equal(fakeRuns(c2).size, 0);
  // 人工对账后转 outcome_unknown
  const rec = await c2.runtimeExecution.supervisor.reconcileRun();
  assert.ok(rec.actions.some((a) => a.runId === req.runId));
});

test('OB8：已 Accepted 后重复 Dispatch → Replay，Adapter 只启动一次', async (t) => {
  const { c, seed } = setup(t, 'ob-replay-');
  const root = await authorize(c, seed);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: root, runRequestId: 'ob-8', adapterId: 'fake', text: 'x', riskLevel: 'low' });
  const first = await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  assert.equal(first.status, 'accepted');
  const second = await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  assert.equal(second.replay, true);
  assert.equal(fakeRuns(c).size, 1);
  const finished = await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId });
  assert.equal(finished.status, 'completed');
  const third = await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  assert.equal(third.replay, true);
  assert.equal(fakeRuns(c).size, 1);
});

test('OB9：数据库唯一约束阻止重复 Outbox 写入', (t) => {
  const { c } = setup(t, 'ob-unique-');
  const rs = c.__internal.runStore;
  rs.putOutbox({ commandId: 'cmd-1', runId: 'run-u', adapterId: 'fake', payload: {}, state: 'pending' });
  assert.throws(() => rs.putOutbox({ commandId: 'cmd-2', runId: 'run-u', adapterId: 'fake', payload: {}, state: 'pending' }),
    (e) => e.code === 'DB_CONSTRAINT_UNIQUE' || /UNIQUE/i.test(String(e.message)));
});

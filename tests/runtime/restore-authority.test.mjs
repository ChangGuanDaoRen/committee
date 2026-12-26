// POC-12.6：Parent-Owned Restore Facts（调用者不能提供任何可信事实）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

async function setup(t) {
  const dir = tmp(t, 'restore-authority-');
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'agent-1', kind: 'service', displayName: 'agent' });
  const membershipId = c.commands.grantMembership(root, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  const mandate = c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.checkpoint.content.read', 'runtime.run.resume', 'runtime.run.inspect'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: 'restore-1', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low' });
  await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  const finished = await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId });
  assert.equal(finished.status, 'completed');
  return { c, dir, seed, root, agent, runId: req.runId, sessionId: `session-${req.runId}`, membershipId, mandateId: mandate.payload.mandateId };
}

test('RA1：Run 投影缺失 → Quarantine RUN_NOT_FOUND，不能靠 Checkpoint 恢复', async (t) => {
  const { c, agent, runId, sessionId } = await setup(t);
  c.__internal.runStore.__rawDatabaseForTests.exec(`DELETE FROM run_projection WHERE run_id = '${runId}'`);
  const r = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  assert.equal(r.mode, 'quarantine');
  assert.ok(r.reasons.includes('RUN_NOT_FOUND'));
  assert.equal(r.factsSource, 'parent');
});

test('RA2：Usage Ledger 不可读 → Quarantine LEDGER_UNAVAILABLE', async (t) => {
  const { c, dir, agent, runId, sessionId } = await setup(t);
  const ledgerDir = path.join(dir, 'model-usage');
  const files = fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir) : [];
  const file = path.join(ledgerDir, files.find((f) => f.includes(runId)) ?? `${runId}.json`);
  assert.equal(fs.existsSync(file), true, `ledger file exists: ${ledgerDir}:${files.join(',')}`);
  fs.writeFileSync(file, '{not-json');
  const r = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  assert.equal(r.mode, 'quarantine');
  assert.ok(r.reasons.includes('LEDGER_UNAVAILABLE'), JSON.stringify(r.reasons));
});

test('RA3：Tool Journal 不可读 → Quarantine TOOL_JOURNAL_UNAVAILABLE', async (t) => {
  const { c, agent, sessionId } = await setup(t);
  c.__internal.journal.close();
  const r = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  assert.equal(r.mode, 'quarantine');
  assert.ok(r.reasons.includes('TOOL_JOURNAL_UNAVAILABLE'));
});

test('RA4：Membership 撤销后不允许恢复（即使 Session/Checkpoint 仍存在）', async (t) => {
  const { c, root, agent, sessionId, membershipId } = await setup(t);
  c.commands.revokeMembership(root, { membershipId, reason: 'test revoke' });
  await assert.rejects(() => c.agentSessions.inspectRecoveryEligibility(agent, { sessionId }),
    (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('RA5：调用者伪造 runtimeFacts / expected / runStatus 不改变实际结果', async (t) => {
  const { c, agent, sessionId } = await setup(t);
  const a = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  const b = await c.agentSessions.inspectRecoveryEligibility(agent, {
    sessionId, runStatus: 'running',
    runtimeFacts: { runStatus: 'running', ledger: { settled: [], dispatchStarted: [] }, journal: [], contextOk: true },
    expected: { principalId: 'attacker', committeeId: 'evil', membershipId: 'm-evil' },
  });
  assert.equal(a.mode, b.mode);
  assert.deepEqual(a.reasons, b.reasons);
  assert.equal(b.mode, 'quarantine');
  assert.ok(b.reasons.includes('RUN_COMPLETED'));
});

test('RA6：调用者传入 deadlineAt / authorizedDeadlineAt 不能延长原 Run Deadline', async (t) => {
  const { c, agent, sessionId } = await setup(t);
  const real = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  const forged = await c.agentSessions.inspectRecoveryEligibility(agent, {
    sessionId, deadlineAt: Date.now() + 999999999, authorizedDeadlineAt: Date.now() + 999999999,
    runtimeFacts: { originalDeadlineAt: Date.now() + 999999999 },
  });
  assert.deepEqual(forged.reasons, real.reasons);
});

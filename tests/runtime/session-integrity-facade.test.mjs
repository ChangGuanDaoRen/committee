// POC-12.9：公开 Integrity Facade 暴露稳定 problems/reasons，且畸形 JSON 不抛出。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-facade-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function setup(t) {
  const dir = tmp(t);
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'agent-1', kind: 'service', displayName: 'agent' });
  const membershipId = c.commands.grantMembership(root, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.checkpoint.content.read', 'runtime.run.resume', 'runtime.run.inspect'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });
  const finished = await c.runtime.startRun({ actorContext: agent, runRequestId: 'facade-1', adapterId: 'controlled-worker', text: 'integrity', riskLevel: 'low', maxWallClockMs: 30000 });
  assert.equal(finished.status, 'completed');
  return { c, agent, committeeId: seed.committeeId, runId: finished.runId };
}

test('SIF1：公开 integrity 返回 problems 与 reasons；畸形 Action Snapshot JSON 返回稳定问题', async (t) => {
  const { c, agent, committeeId, runId } = await setup(t);
  const ok = c.agentSessions.integrity(agent, { committeeId });
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));
  assert.equal(ok.status, 'ok');
  assert.equal(ok.unavailable, false);
  assert.deepEqual(ok.reasons, ok.problems);

  const raw = c.__internal.agentSessionStore.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_action_snapshot_no_update');
  raw.exec(`UPDATE agent_action_snapshot SET action_json='{broken' WHERE session_id='session-${runId}'`);
  const bad = c.agentSessions.integrity(agent, { committeeId });
  assert.equal(bad.status, 'ok');
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => p.type === 'ACTION_SNAPSHOT_INVALID_JSON'), JSON.stringify(bad.problems));
  assert.deepEqual(bad.reasons, bad.problems);
  assert.equal(bad.sessionCount >= 1, true);
});

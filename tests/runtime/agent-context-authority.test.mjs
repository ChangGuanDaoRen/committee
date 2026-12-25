import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

test('CA1：调用者 metadata.agentContext 不能伪造 Principal/来源/工具', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-authority-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows handle */ } });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const mem = c.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed.rootPrincipal && m.status === 'active');
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: mem.membership_id,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read', 'runtime.run.inspect'],
    toolIds: [], resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const req = await c.runtimeExecution.supervisor.requestRun({
    actorContext: root, runRequestId: 'ctx-authority-1', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low',
    metadata: { agentContext: { principalId: 'attacker', membershipId: 'forged', committeeId: 'evil', allowedTools: ['shell'], allowedSources: ['other-vault'], engineBuildHash: 'forged' } },
  });
  await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId });
  const record = c.__internal.adapterRegistry.get('controlled-worker').adapter.__runsForTests().get(req.runId);
  assert.equal(record.launchContext.principalId, seed.rootPrincipal);
  assert.notEqual(record.launchContext.principalId, 'attacker');
  assert.equal(record.launchContext.committeeId, seed.committeeId);
  assert.ok(!record.launchContext.allowedToolIds.includes('shell'));
  assert.ok(!record.launchContext.allowedSourceIds.includes('other-vault'));
  assert.notEqual(record.launchContext.engineBuildHash, 'forged');
});

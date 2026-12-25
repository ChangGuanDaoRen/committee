import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

test('RS1：requestRun 与 dispatchRun 解耦；waitForRun 返回终态', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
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
    actorContext: root, runRequestId: 'sup-1', adapterId: 'fake', text: 'hello', riskLevel: 'low',
  });
  assert.equal(req.status, 'requested');
  const dispatched = await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  assert.equal(dispatched.status, 'accepted');
  const waited = await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId });
  assert.equal(waited.status, 'completed');
  const rec = await c.runtimeExecution.supervisor.reconcileRun();
  assert.equal(rec.scanned, 1);
  assert.equal(rec.actions.length, 0);
});

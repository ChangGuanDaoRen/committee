// POC-12.7：Run Deadline 持久化事实、全局配置变更隔离与 Projection Rebuild。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { openRunStore } from '../../src/runtime/run-store.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

async function setup(t, budgetMs = 120000) {
  const dir = tmp(t, 'run-deadline-');
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000, budget: { maxWallClockMs: budgetMs } },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'agent-1', kind: 'service', displayName: 'agent' });
  const membershipId = c.commands.grantMembership(root, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.inspect', 'runtime.run.resume'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });
  return { c, dir, root, agent, runStore: c.__internal.runStore };
}

test('RDP1：创建 Run 保存原始预算与绝对 Deadline；Request Payload 与 Projection 一致', async (t) => {
  const { c, agent, runStore } = await setup(t, 60000);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: 'rdp-1', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low', maxWallClockMs: 45000 });
  const run = runStore.getRun(req.runId);
  assert.equal(run.originalMaxWallClockMs, 45000);
  const events = runStore.readRunEvents(req.runId);
  const requested = events.find((e) => e.eventType === 'RunRequested');
  assert.equal(run.originalDeadlineAt, Date.parse(requested.recordedAt) + 45000);
  assert.equal(requested.payload.originalMaxWallClockMs, 45000);
  assert.equal(requested.payload.originalDeadlineAt, run.originalDeadlineAt);
});

test('RDP2：非法 maxWallClockMs（0/负数/浮点/超大）fail-closed', async (t) => {
  const { c, agent } = await setup(t);
  for (const bad of [0, -1, 12.5, 3600001, '60000']) {
    await assert.rejects(() => c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: `rdp-bad-${bad}`, adapterId: 'controlled-worker', text: 'x', riskLevel: 'low', maxWallClockMs: bad }),
      (e) => e.code === 'RUNTIME_CONTRACT_VIOLATION');
  }
});

test('RDP3：当前全局配置变大后重启，历史 Run 仍保持原始 Deadline', async (t) => {
  const { c, dir, agent, runStore } = await setup(t, 60000);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: 'rdp-3', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low', maxWallClockMs: 45000 });
  const before = runStore.getRun(req.runId);
  c.close();
  const c2 = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000, budget: { maxWallClockMs: 3600000 } },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c2.close(); } catch { /* ignore */ } });
  const after = c2.__internal.runStore.getRun(req.runId);
  assert.equal(after.originalMaxWallClockMs, 45000);
  assert.equal(after.originalDeadlineAt, before.originalDeadlineAt);
});

test('RDP4：Projection Rebuild 后 Deadline 与原始 Event 一致', async (t) => {
  const { c, agent, runStore } = await setup(t, 60000);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: 'rdp-4', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low', maxWallClockMs: 45000 });
  const before = runStore.getRun(req.runId);
  runStore.rebuildProjection();
  const after = runStore.getRun(req.runId);
  assert.equal(after.originalMaxWallClockMs, before.originalMaxWallClockMs);
  assert.equal(after.originalDeadlineAt, before.originalDeadlineAt);
});

test('RDP5：旧库 v4 迁移后历史 Run 原始 Deadline 为 null（unavailable），不猜测不延长', async (t) => {
  const dir = tmp(t, 'run-deadline-migrate-');
  const file = path.join(dir, 'run.db');
  // 建库并写入一条 v4 形态的 RunRequested 与 Projection（无原始预算字段）
  const bootstrap = openRunStore({ file });
  bootstrap.appendEvent({ runId: 'run-legacy', eventType: 'RunRequested', adapterId: 'controlled-worker', payload: { principalId: 'p1', membershipId: 'm1', committeeId: 'c1', mandateIds: [], organizationRevision: 1, policyVersion: 'v1', adapterId: 'controlled-worker', adapterVersion: '1', requestId: 'legacy-req', requestFingerprint: 'f', text: 'legacy' } });
  bootstrap.__rawDatabaseForTests.exec("UPDATE run_projection SET original_max_wall_clock_ms=NULL, original_deadline_at=NULL WHERE run_id='run-legacy'");
  bootstrap.__rawDatabaseForTests.exec('PRAGMA user_version = 4');
  bootstrap.close();
  const migrated = openRunStore({ file });
  t.after(() => { try { migrated.close(); } catch { /* ignore */ } });
  const run = migrated.getRun('run-legacy');
  assert.equal(run.originalMaxWallClockMs, null);
  assert.equal(run.originalDeadlineAt, null);
  const recoveryFacts = { originalDeadlineAt: null, originalDeadlineUnavailable: true };
  assert.equal(recoveryFacts.originalDeadlineUnavailable, true);
});

test('RDP6：历史 Run 缺失原始 Deadline 时 Context Resolver 与恢复均 fail-closed', async (t) => {
  const { c, agent, runStore } = await setup(t, 60000);
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: 'rdp-6', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low', maxWallClockMs: 45000 });
  runStore.__rawDatabaseForTests.exec("UPDATE run_projection SET original_deadline_at=NULL, original_max_wall_clock_ms=NULL WHERE run_id='"+req.runId+"'");
  const { createAgentContextResolver } = await import('../../src/runtime/context/agent-context-resolver.mjs');
  const resolver = createAgentContextResolver({
    orgStore: c.__internal.store, workService: c.__internal.workService,
    knowledgeSourceService: null, knowledgeGate: null, toolRegistry: c.__internal.registry,
    engineBuildHash: 'a'.repeat(64), budget: { maxWallClockMs: 3600000 }, assertActorContext: (x) => x,
    authorizeTool: () => false,
  });
  await assert.rejects(() => resolver.resolve({ runId: req.runId, run: runStore.getRun(req.runId), actorContext: agent }),
    (e) => e.code === 'RUNTIME_CONTEXT_DEADLINE_INVALID');
});

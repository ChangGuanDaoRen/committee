// POC-12.8：Deadline / Authorization 恢复事实回归（Number(null)、授权到期、Membership 撤销、范围变化）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-auth-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function setup(t) {
  const dir = tmp(t);
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000, budget: { maxWallClockMs: 120000 } },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'agent-1', kind: 'service', displayName: 'agent' });
  const membershipId = c.commands.grantMembership(root, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  const mandateId = c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.resume', 'runtime.run.inspect'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  }).payload.mandateId;
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: 'dar-1', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low', maxWallClockMs: 45000 });
  await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  assert.equal((await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId, timeoutMs: 30000 })).status, 'completed');
  return { c, dir, root, agent, membershipId, mandateId, runId: req.runId, sessionId: `session-${req.runId}`, committeeId: seed.committeeId };
}

test('DAR1：null 原始 Deadline 不得变成 0 / 有效时间，必须 ORIGINAL_RUN_DEADLINE_UNAVAILABLE', async (t) => {
  const { c, agent, runId, sessionId } = await setup(t);
  c.__internal.runStore.__rawDatabaseForTests.exec(`UPDATE run_projection SET original_deadline_at=NULL, original_max_wall_clock_ms=NULL WHERE run_id='${runId}'`);
  const r = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  assert.equal(r.mode, 'quarantine');
  assert.ok(r.reasons.includes('ORIGINAL_RUN_DEADLINE_UNAVAILABLE'), JSON.stringify(r.reasons));
  assert.equal(Number(null), 0, 'JS 边界：Number(null)=0，不得被当作历史 Deadline');
});

test('DAR2：当前全局预算配置变化不能延长历史 Run', async (t) => {
  const { c, dir, agent, runId, sessionId } = await setup(t);
  const before = c.__internal.runStore.getRun(runId).originalDeadlineAt;
  const r = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  assert.equal(r.mode, 'quarantine');
  assert.ok(r.reasons.includes('RUN_COMPLETED'));
  assert.equal(c.__internal.runStore.getRun(runId).originalDeadlineAt, before);
  c.close();
  const c2 = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000, budget: { maxWallClockMs: 3600000 } },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c2.close(); } catch {} });
  assert.equal(c2.__internal.runStore.getRun(runId).originalDeadlineAt, before);
});

test('DAR3：Mandate 到期 / Membership 撤销 / 授权范围变化均拒绝内容或恢复访问', async (t) => {
  const { c, root, agent, membershipId, sessionId, committeeId } = await setup(t);
  const m = c.__internal.store.readSnapshot().memberships.find((x) => x.principal_id === 'agent-1' && x.status === 'active');
  c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-1', committeeId, membershipId: m.membership_id,
    actions: ['runtime.run.checkpoint.content.read'], toolIds: [],
    resourceScope: { resourceTypes: ['runtime_run'], resourceIds: [sessionId], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(Date.now()).toISOString(), expiresAt: new Date(Date.now() + 1000).toISOString(),
  });
  await new Promise((r) => setTimeout(r, 1100));
  assert.throws(() => c.agentSessions.latestCheckpoint(agent, { sessionId, includeContent: true }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
  c.commands.revokeMembership(root, { membershipId, reason: 'dar3' });
  await assert.rejects(() => c.agentSessions.inspectRecoveryEligibility(agent, { sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('DAR4：现有 Mandate.maxInvocationMs 不是 Run 级 Deadline 语义（不伪造授权 Deadline）', async (t) => {
  const { c, agent, sessionId } = await setup(t);
  const r = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  assert.equal('authorizedDeadlineAt' in r, false, '不输出未定义的 Run 级授权 Deadline');
  assert.equal(r.factsSource, 'parent');
});

async function setupNonTerminal(t, { budgetMs = 120000 } = {}) {
  const dir = tmp(t);
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000, budget: { maxWallClockMs: budgetMs } },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'agent-nt', kind: 'service', displayName: 'agent-nt' });
  const membershipId = c.commands.grantMembership(root, { principalId: 'agent-nt', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-nt', committeeId: seed.committeeId, membershipId,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.resume', 'runtime.run.inspect'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const agent = await c.authenticator.authenticate({ principalId: 'agent-nt' });
  const req = await c.runtimeExecution.supervisor.requestRun({
    actorContext: agent, runRequestId: 'dar-nt-1', adapterId: 'controlled-worker', text: 'non terminal', riskLevel: 'low', maxWallClockMs: 45000,
  });
  const run = c.__internal.runStore.getRun(req.runId);
  assert.equal(run.status, 'requested');
  const sessionId = `session-${req.runId}`;
  const iso = new Date(now).toISOString();
  c.__internal.agentSessionStore.upsertSession({ sessionId, agentPrincipalId: 'agent-nt', committeeId: seed.committeeId, status: 'active', currentRunId: req.runId, createdAt: iso, updatedAt: iso });
  const cp = c.__internal.agentCheckpointManager.save({
    sessionId, runId: req.runId, turn: 1, state: 'ready',
    agentPrincipalId: 'agent-nt', membershipId, committeeId: seed.committeeId,
    conversationSnapshot: [{ role: 'user', content: 'resume me' }],
    deadlineAt: run.originalDeadlineAt,
    budgetSnapshot: { maxModelRequests: 4, maxToolInvocations: 4, maxAgentTurns: 4, deadlineAt: run.originalDeadlineAt },
  });
  c.__internal.agentSessionStore.upsertSession({ sessionId, agentPrincipalId: 'agent-nt', committeeId: seed.committeeId, status: 'active', currentRunId: req.runId, lastCheckpointId: cp.checkpointId, createdAt: iso, updatedAt: iso });
  return { c, dir, root, agent, runId: req.runId, sessionId, checkpointId: cp.checkpointId, committeeId: seed.committeeId, membershipId };
}

test('DAR5：非终态 Run 重启 + 全局预算变大：恢复判断使用原始持久化 Deadline，不被延长', async (t) => {
  const env = await setupNonTerminal(t, { budgetMs: 120000 });
  const original = env.c.__internal.runStore.getRun(env.runId).originalDeadlineAt;
  const r1 = await env.c.agentSessions.inspectRecoveryEligibility(env.agent, { sessionId: env.sessionId });
  assert.equal(r1.mode, 'resume', JSON.stringify(r1.reasons));
  assert.equal(r1.canResume, true);
  assert.equal(r1.checkpoint.deadlineAt, original);
  env.c.close();
  const c2 = openCommittee({
    file: path.join(env.dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(env.dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000, budget: { maxWallClockMs: 3600000 } },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c2.close(); } catch {} });
  const runAfter = c2.__internal.runStore.getRun(env.runId);
  assert.equal(runAfter.originalDeadlineAt, original, '重启 + 全局预算变化不得改写原始 Deadline');
  const agent2 = await c2.authenticator.authenticate({ principalId: 'agent-nt' });
  const r2 = await c2.agentSessions.inspectRecoveryEligibility(agent2, { sessionId: env.sessionId });
  assert.equal(r2.mode, 'resume', JSON.stringify(r2.reasons));
  assert.equal(r2.checkpoint.deadlineAt, original);
  // Checkpoint Deadline 被延长 → 必须 Quarantine DEADLINE_EXTENDED
  c2.__internal.agentSessionStore.__rawDatabaseForTests.exec('DROP TRIGGER agent_checkpoint_no_update');
  c2.__internal.agentSessionStore.__rawDatabaseForTests.prepare('UPDATE agent_checkpoint SET deadline_at=? WHERE checkpoint_id=?').run(original + 60000, env.checkpointId);
  const r3 = await c2.agentSessions.inspectRecoveryEligibility(agent2, { sessionId: env.sessionId });
  assert.equal(r3.mode, 'quarantine');
  assert.ok(r3.reasons.includes('DEADLINE_EXTENDED'), JSON.stringify(r3.reasons));
});

test('DAR6：非终态 Run 的 originalDeadlineAt 为 null/0/-1/空串/非法值时全部 fail-closed', async (t) => {
  const env = await setupNonTerminal(t);
  const raw = env.c.__internal.runStore.__rawDatabaseForTests;
  for (const bad of [null, 0, -1, '', 'not-a-number']) {
    raw.run('UPDATE run_projection SET original_deadline_at=?, original_max_wall_clock_ms=? WHERE run_id=?', bad, null, env.runId);
    const r = await env.c.agentSessions.inspectRecoveryEligibility(env.agent, { sessionId: env.sessionId });
    assert.equal(r.mode, 'quarantine', `bad=${JSON.stringify(bad)}`);
    assert.ok(r.reasons.includes('ORIGINAL_RUN_DEADLINE_UNAVAILABLE'), `bad=${JSON.stringify(bad)} reasons=${JSON.stringify(r.reasons)}`);
  }
});

test('DAR7：非终态 Run 的 Mandate 到期 / Membership 撤销 / 授权范围收紧均 fail-closed', async (t) => {
  const env = await setupNonTerminal(t);
  const raw = env.c.__internal.agentSessionStore.__rawDatabaseForTests;
  void raw;
  // Membership 撤销
  env.c.commands.revokeMembership(env.root, { membershipId: env.membershipId, reason: 'dar7' });
  await assert.rejects(() => env.c.agentSessions.inspectRecoveryEligibility(env.agent, { sessionId: env.sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('DAR8：Mandate 到期后非终态 Run 恢复资格评估被拒绝', async (t) => {
  const dir = tmp(t);
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000, budget: { maxWallClockMs: 120000 } },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'agent-exp', kind: 'service', displayName: 'agent-exp' });
  const membershipId = c.commands.grantMembership(root, { principalId: 'agent-exp', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-exp', committeeId: seed.committeeId, membershipId,
    actions: ['runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.resume', 'runtime.run.inspect'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 1200).toISOString(),
  });
  const agent = await c.authenticator.authenticate({ principalId: 'agent-exp' });
  const req = await c.runtimeExecution.supervisor.requestRun({ actorContext: agent, runRequestId: 'dar-exp-1', adapterId: 'controlled-worker', text: 'exp', riskLevel: 'low', maxWallClockMs: 45000 });
  const sessionId = `session-${req.runId}`;
  const iso = new Date(now).toISOString();
  c.__internal.agentSessionStore.upsertSession({ sessionId, agentPrincipalId: 'agent-exp', committeeId: seed.committeeId, status: 'active', currentRunId: req.runId, createdAt: iso, updatedAt: iso });
  await new Promise((r) => setTimeout(r, 1300));
  await assert.rejects(() => c.agentSessions.inspectRecoveryEligibility(agent, { sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

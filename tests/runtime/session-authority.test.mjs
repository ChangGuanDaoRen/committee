// POC-12.6：公开 Agent Session API 的访问控制与敏感内容边界。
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
  const dir = tmp(t, 'session-authority-');
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const actions = ['runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read', 'runtime.run.inspect', 'runtime.run.events.read', 'runtime.run.resume', 'runtime.run.checkpoint.content.read'];
  function addMember(principalId) {
    c.commands.registerPrincipal(root, { principalId, kind: 'service', displayName: principalId });
    const membershipId = c.commands.grantMembership(root, { principalId, committeeId: seed.committeeId }).payload.membershipId;
    c.commands.issueMandate(root, {
      granteePrincipalId: principalId, committeeId: seed.committeeId, membershipId,
      actions, toolIds: [],
      resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: [] },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    });
    return membershipId;
  }
  addMember('agent-1');
  addMember('other-1');
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });
  const other = await c.authenticator.authenticate({ principalId: 'other-1' });
  const req = await c.runtimeExecution.supervisor.requestRun({
    actorContext: agent, runRequestId: 'sess-auth-1', adapterId: 'controlled-worker', text: 'session access test', riskLevel: 'low',
  });
  await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  const finished = await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId });
  assert.equal(finished.status, 'completed');
  const sessionId = `session-${req.runId}`;
  return { c, seed, root, agent, other, sessionId, runId: req.runId, committeeId: seed.committeeId };
}

test('SA1：无 ActorContext / 伪造 ActorContext 查询 Session 被拒绝', async (t) => {
  const { c, sessionId } = await setup(t);
  assert.throws(() => c.agentSessions.get(null, { sessionId }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_REQUIRED' || e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
  assert.throws(() => c.agentSessions.get({ principalId: 'agent-1' }, { sessionId }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
  assert.throws(() => c.agentSessions.events({}, { sessionId }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED' || e.code === 'AUTH_ACTOR_CONTEXT_REQUIRED');
});

test('SA2：其他 Principal 不能读取他人 Session（不泄漏存在性）', async (t) => {
  const { c, sessionId, other } = await setup(t);
  assert.throws(() => c.agentSessions.get(other, { sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
  assert.throws(() => c.agentSessions.events(other, { sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
  assert.throws(() => c.agentSessions.latestCheckpoint(other, { sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
  // 不存在的 session 与无权读取同一错误，避免探测
  assert.throws(() => c.agentSessions.get(other, { sessionId: 'session-does-not-exist' }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('SA3：Session List 必须显式 Committee Scope，只返回本人的 Session', async (t) => {
  const { c, agent, other, committeeId } = await setup(t);
  assert.throws(() => c.agentSessions.list(agent), (e) => e.code === 'RUNTIME_SESSION_SCOPE_REQUIRED');
  const mine = c.agentSessions.list(agent, { committeeId });
  assert.equal(mine.length >= 1, true);
  assert.ok(mine.every((s) => s.agentPrincipalId === 'agent-1'));
  const theirs = c.agentSessions.list(other, { committeeId });
  assert.equal(theirs.length, 0);
});

test('SA4：Event 读取有归属/权限校验；授权后返回真实事件', async (t) => {
  const { c, agent, other, sessionId } = await setup(t);
  const events = c.agentSessions.events(agent, { sessionId });
  assert.ok(events.length > 0);
  assert.ok(events.some((e) => e.eventType === 'AgentModelRequestDispatched'));
  assert.throws(() => c.agentSessions.events(other, { sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('SA5：Checkpoint 默认只返回脱敏元数据；完整 Conversation/Pending Action 需单独授权', async (t) => {
  const { c, agent, sessionId } = await setup(t);
  const meta = c.agentSessions.latestCheckpoint(agent, { sessionId });
  assert.ok(meta);
  assert.equal(meta.conversationSnapshot, undefined);
  assert.equal(meta.pendingAction, undefined);
  assert.equal(meta.toolResults, undefined);
  assert.ok(meta.checkpointId && meta.sessionId && meta.runId && 'resumeEligibility' in meta);
  const full = c.agentSessions.latestCheckpoint(agent, { sessionId, includeContent: true });
  assert.ok(Array.isArray(full.conversationSnapshot));
});

test('SA6：普通查询不能执行 Resume；Adapter resume:false 保持拒绝', async (t) => {
  const { c, agent, sessionId } = await setup(t);
  assert.equal(typeof c.agentSessions.restore, 'undefined');
  const request = await c.agentSessions.requestResume(agent, { sessionId });
  assert.equal(request.runtimeResumeSupported, false);
  await assert.rejects(() => c.agentSessions.executeResume(agent, { sessionId }),
    (e) => ['RUNTIME_RESUME_QUARANTINED', 'RUNTIME_CAPABILITY_UNSUPPORTED', 'RUNTIME_RESUME_REQUIRES_SUPERVISOR'].includes(e.code));
});

test('SA7：Integrity 只返回当前主体/委员会范围，不泄漏全库结构', async (t) => {
  const { c, agent, other, committeeId } = await setup(t);
  assert.throws(() => c.agentSessions.integrity(agent), (e) => e.code === 'RUNTIME_SESSION_SCOPE_REQUIRED');
  const mine = c.agentSessions.integrity(agent, { committeeId });
  assert.equal(mine.scope, 'scoped');
  assert.equal(mine.sessionCount >= 1, true, JSON.stringify(mine));

  assert.equal(mine.integrityScope, 'scoped');
  assert.equal(mine.ok, true, JSON.stringify(mine));
  assert.equal(mine.unavailable, false);
  assert.equal(mine.status, 'ok');
  const theirs = c.agentSessions.integrity(other, { committeeId });
  assert.equal(theirs.sessionCount, 0);
  assert.equal(theirs.scope, 'scoped');
});

test('SA8：调用者伪造 runtimeFacts / expected / runStatus 不能改变恢复资格', async (t) => {
  const { c, agent, other, sessionId } = await setup(t);
  const forged = await c.agentSessions.inspectRecoveryEligibility(agent, {
    sessionId, runStatus: 'running',
    runtimeFacts: { runStatus: 'running', ledger: { settled: [], dispatchStarted: [] }, journal: [] },
    expected: { principalId: 'other-1', committeeId: 'evil' },
  });
  assert.equal(forged.factsSource, 'parent');
  assert.equal(forged.mode, 'quarantine');
  assert.ok(forged.reasons.includes('RUN_COMPLETED'));
  // 无权限的主体仍被拒绝，不能靠伪造 expected 提权
  await assert.rejects(() => c.agentSessions.inspectRecoveryEligibility(other, { sessionId }),
    (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('SA9：公开 API 不暴露底层 Store / CheckpointManager', async (t) => {
  const { c } = await setup(t);
  assert.equal(c.agentSessions.store, undefined);
  assert.equal(c.agentSessions.checkpointManager, undefined);
  assert.equal(c.agentSessions.__store, undefined);
  assert.equal(typeof c.agentSessions.inspectRecoveryEligibility, 'function');
});

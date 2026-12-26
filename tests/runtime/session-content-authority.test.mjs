// POC-12.7：Session 敏感内容独立授权（最小权限主体）。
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
  const dir = tmp(t, 'session-content-');
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }],
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  function addRun(principalId, actions) {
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
  const common = ['runtime.run.start', 'runtime.run.inspect'];
  addRun('reader', [...common, 'runtime.run.read']);
  addRun('events', [...common, 'runtime.run.read', 'runtime.run.events.read']);
  addRun('content', [...common, 'runtime.run.read', 'runtime.run.checkpoint.content.read']);
  addRun('other', [...common, 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.checkpoint.content.read']);
  const reader = await c.authenticator.authenticate({ principalId: 'reader' });
  const events = await c.authenticator.authenticate({ principalId: 'events' });
  const content = await c.authenticator.authenticate({ principalId: 'content' });
  const other = await c.authenticator.authenticate({ principalId: 'other' });
  async function startWith(principal, id) {
    const finished = await c.runtime.startRun({ actorContext: principal, runRequestId: id, adapterId: 'controlled-worker', text: id, riskLevel: 'low', maxWallClockMs: 30000 });
    assert.equal(finished.status, 'completed');
    return { runId: finished.runId, sessionId: `session-${finished.runId}` };
  }
  const rContent = await startWith(content, 'sca-content');
  return { c, dir, seed, root, reader, events, content, other, startWith,
    sessionId: rContent.sessionId,
    committeeId: seed.committeeId };
}

test('SCA1：只有 runtime.run.read 的主体能读元数据，不能读事件或完整内容', async (t) => {
  const { c, reader, sessionId } = await setup(t);
  const raw = c.__internal.agentSessionStore.__rawDatabaseForTests;
  raw.exec("UPDATE agent_session SET agent_principal_id='reader' WHERE session_id='"+sessionId+"'");
  const meta = c.agentSessions.latestCheckpoint(reader, { sessionId });
  assert.equal(meta.checkpointId !== undefined, true);
  assert.equal('conversationSnapshot' in meta, false);
  assert.throws(() => c.agentSessions.latestCheckpoint(reader, { sessionId, includeContent: true }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
  assert.throws(() => c.agentSessions.events(reader, { sessionId }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('SCA2：只有 runtime.run.events.read 的主体能读事件元数据，不能读完整内容', async (t) => {
  const { c, events, sessionId } = await setup(t);
  const raw = c.__internal.agentSessionStore.__rawDatabaseForTests;
  raw.exec("UPDATE agent_session SET agent_principal_id='events' WHERE session_id='"+sessionId+"'");
  const list = c.agentSessions.events(events, { sessionId });
  assert.ok(list.length > 0);
  assert.equal('payload' in list[0], false, '事件接口不得间接暴露 payload 内容');
  assert.throws(() => c.agentSessions.latestCheckpoint(events, { sessionId, includeContent: true }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('SCA3：具有独立内容读取权限的主体才能读取完整 Checkpoint', async (t) => {
  const { c, content, sessionId } = await setup(t);
  assert.equal('conversationSnapshot' in c.agentSessions.latestCheckpoint(content, { sessionId }), false);
  const full = c.agentSessions.latestCheckpoint(content, { sessionId, includeContent: true });
  assert.equal(Array.isArray(full.conversationSnapshot), true);
  assert.ok('pendingAction' in full);
});

test('SCA4：其他 Principal 不能通过内容接口读取他人 Session；不存在与无权无差异', async (t) => {
  const { c, other, sessionId } = await setup(t);
  assert.throws(() => c.agentSessions.latestCheckpoint(other, { sessionId, includeContent: true }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
  let missing, forbidden;
  try { c.agentSessions.latestCheckpoint(other, { sessionId: 'session-not-found', includeContent: true }); } catch (e) { missing = e; }
  try { c.agentSessions.latestCheckpoint(other, { sessionId, includeContent: true }); } catch (e) { forbidden = e; }
  assert.equal(missing.code, forbidden.code);
  assert.equal(missing.message, forbidden.message);
});

test('SCA5：Membership 撤销后内容权限立即失效', async (t) => {
  const { c, root, content, sessionId } = await setup(t);
  const m = c.__internal.store.readSnapshot().memberships.find((x) => x.principal_id === 'content' && x.status === 'active');
  c.commands.revokeMembership(root, { membershipId: m.membership_id, reason: 'content revoke' });
  assert.throws(() => c.agentSessions.latestCheckpoint(content, { sessionId, includeContent: true }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

test('SCA6：伪造 ActorContext / Session ID 不能绕过授权', async (t) => {
  const { c, content, sessionId } = await setup(t);
  assert.throws(() => c.agentSessions.latestCheckpoint({ principalId: 'content' }, { sessionId, includeContent: true }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
  assert.throws(() => c.agentSessions.latestCheckpoint(content, { sessionId: 'session-forged-id', includeContent: true }), (e) => e.code === 'RUNTIME_SESSION_FORBIDDEN');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgentSessionStore, createAgentSession, createCheckpointManager } from '../../src/agent-engine/index.mjs';

const FUTURE = () => Date.now() + 60000;
function sha256(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }
function snapHash(snapshot) { return sha256(JSON.stringify(snapshot)); }

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-checkpoint-'));
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  const manager = createCheckpointManager({ store, engineBuildHash: 'build-1' });
  store.upsertSession(createAgentSession({ sessionId: 's1', agentPrincipalId: 'p1', committeeId: 'c1' }));
  t.after(() => { try { store.close(); } catch { /* ignore */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return { dir, store, manager };
}

test('CP1：Checkpoint 保存并可按 Session 读取', (t) => {
  const { store, manager } = setup(t);
  const c = manager.save({ sessionId: 's1', runId: 'r1', turn: 2, state: 'ready', completedToolCallIds: ['t1'], settledModelRequestIds: ['m1'], deadlineAt: FUTURE() });
  assert.equal(c.turn, 2);
  assert.equal(c.schemaVersion, 4);
  assert.equal(store.latestCheckpoint('s1').checkpointId, c.checkpointId);
});

test('CP2：已 DISPATCHED 未结算 → quarantine；已完成可恢复', (t) => {
  const { manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', completedToolCallIds: ['t1'], conversationSnapshot: snap, deadlineAt: FUTURE() });
  assert.equal(manager.evaluate({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } }).mode, 'resume');
  manager.save({ sessionId: 's1', runId: 'r1', turn: 2, state: 'processing_tool_result', unsettledRequestIds: ['m2'], conversationSnapshot: snap, deadlineAt: FUTURE() });
  const e = manager.evaluate({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } });
  assert.equal(e.mode, 'quarantine');
  assert.ok(e.reasons.includes('UNSETTLED_MODEL_REQUESTS'));
});

test('CP3：Build 变化 / 已取消 / Hash 不匹配拒绝恢复', (t) => {
  const { manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: FUTURE() });
  assert.ok(manager.evaluate({ sessionId: 's1', runStatus: 'running', conversationHash: 'hash-b' }).reasons.includes('CONVERSATION_HASH_MISMATCH'));
  assert.ok(manager.evaluate({ sessionId: 's1', runStatus: 'cancelled' }).reasons.includes('RUN_CANCELLED'));
  const other = createCheckpointManager({
    store: { latestCheckpoint: () => ({ schemaVersion: 3, engineBuildHash: 'build-2', unsettledRequestIds: [], completedToolCallIds: [], state: 'ready', deadlineAt: FUTURE(), conversationSnapshot: snap, snapshotHash: snapHash(snap), conversationHash: snapHash(snap) }) },
    engineBuildHash: 'build-1',
  });
  assert.ok(other.evaluate({ sessionId: 's1', runStatus: 'running' }).reasons.includes('ENGINE_BUILD_MISMATCH'));
});

test('CP4：Checkpoint 跨进程重开后仍可读取，并保持 Hash/Budget', (t) => {
  const { dir, store, manager } = setup(t);
  const snap = [{ role: 'user', content: 'h-3' }];
  manager.save({ sessionId: 's1', runId: 'r1', turn: 3, state: 'ready', conversationSnapshot: snap, completedToolCallIds: ['a'], budgetSnapshot: { maxModelRequests: 4 }, deadlineAt: 1700000000000 });
  store.close();
  const reopened = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  const cp = reopened.latestCheckpoint('s1');
  assert.equal(cp.turn, 3);
  assert.equal(cp.conversationHash, snapHash(snap));
  assert.deepEqual(cp.completedToolCallIds, ['a']);
  assert.equal(cp.budgetSnapshot.maxModelRequests, 4);
  reopened.close();
});

test('CP5：restoreSession 返回真实 Conversation/IDs，缺 Snapshot 拒绝', (t) => {
  const { manager } = setup(t);
  const snap = [{ role: 'user', content: 'hello' }];
  manager.save({ sessionId: 's1', runId: 'r1', turn: 2, state: 'ready', completedToolCallIds: ['t1'], conversationSnapshot: snap, deadlineAt: FUTURE() });
  const r = manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } });
  assert.equal(r.mode, 'resume');
  assert.equal(r.resumeFrom.conversation[0].content, 'hello');
  assert.deepEqual(r.resumeFrom.completedToolCallIds, ['t1']);
  manager.save({ sessionId: 's1', runId: 'r1', turn: 3, state: 'ready', deadlineAt: FUTURE() });
  assert.equal(manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } }).reasons.includes('NO_CONVERSATION_SNAPSHOT'), true);
});

test('CP6：Snapshot 被篡改（Hash 与内容不一致）拒绝恢复', (t) => {
  const { store, manager } = setup(t);
  const snap = [{ role: 'user', content: 'original' }];
  const cp = manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: FUTURE() });
  const raw = store.__rawDatabaseForTests;
  // 直接改底层文件（绕过 append-only 触发器：先删触发器再改）
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  raw.exec(`UPDATE agent_checkpoint SET conversation_snapshot_json = '${JSON.stringify([{ role: 'user', content: 'tampered' }]).replace(/'/g, "''")}' WHERE checkpoint_id = '${cp.checkpointId}'`);
  const r = manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } });
  assert.equal(r.mode, 'quarantine');
  assert.ok(r.reasons.includes('SNAPSHOT_HASH_MISMATCH') || r.reasons.includes('CONVERSATION_HASH_MISMATCH'));
});

test('CP7：Deadline 缺失/过期/外部延长均拒绝恢复', (t) => {
  const { manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: Date.now() - 1000 });
  assert.ok(manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } }).reasons.includes('DEADLINE_EXPIRED'));
  manager.save({ sessionId: 's1', runId: 'r1', turn: 2, state: 'ready', conversationSnapshot: snap, deadlineAt: null });
  assert.ok(manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } }).reasons.includes('CHECKPOINT_DEADLINE_MISSING'));
  const deadline = FUTURE();
  manager.save({ sessionId: 's1', runId: 'r1', turn: 3, state: 'ready', conversationSnapshot: snap, deadlineAt: deadline });
  assert.ok(manager.restoreSession({ sessionId: 's1', runStatus: 'running', deadlineAt: deadline + 60000, runtimeFacts: { originalDeadlineAt: deadline } }).reasons.includes('DEADLINE_EXTEND_FORBIDDEN'));
  assert.equal(manager.restoreSession({ sessionId: 's1', runStatus: 'running', deadlineAt: deadline, runtimeFacts: { originalDeadlineAt: deadline } }).mode, 'resume');
});

test('CP8：Run outcome_unknown / completed / cancelled 不自动恢复', (t) => {
  const { manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: FUTURE() });
  for (const status of ['outcome_unknown', 'completed', 'cancelled', 'failed']) {
    const r = manager.restoreSession({ sessionId: 's1', runStatus: status, runtimeFacts: { originalDeadlineAt: FUTURE() } });
    assert.equal(r.mode, 'quarantine');
  }
});

test('CP9：Pending Action Hash 不一致 / Action Snapshot 缺失拒绝恢复', (t) => {
  const { store, manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  const action = { type: 'final', text: 'done' };
  const saved = store.saveActionSnapshot({
    requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1,
    action, responseHash: sha256('resp'),
  });
  const cp = manager.save({
    sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: FUTURE(),
    pendingAction: { requestId: 'mreq-r1-1', turn: 1, action, actionHash: saved.actionHash },
    actionSnapshotId: saved.snapshotId, actionHash: saved.actionHash, responseHash: saved.responseHash,
    settledModelRequestIds: [],
  });
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'action_persisted', actionSnapshotId: saved.snapshotId, actionHash: saved.actionHash, responseHash: saved.responseHash });
  assert.equal(manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } }).mode, 'resume');
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  raw.exec(`UPDATE agent_checkpoint SET pending_action_json = '{"type":"final","text":"evil"}' WHERE checkpoint_id = '${cp.checkpointId}'`);
  const r = manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } });
  assert.equal(r.mode, 'quarantine');
  assert.ok(r.reasons.includes('PENDING_ACTION_HASH_MISMATCH'));
});

test('CP10：身份绑定与 Runtime 实时事实不一致拒绝恢复', (t) => {
  const { manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  manager.save({
    sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: FUTURE(),
    agentPrincipalId: 'p1', committeeId: 'c1', membershipId: 'm1', workId: 'w1', contextManifestId: 'cmf-1', contextManifestHash: 'mh-1',
  });
  const mismatch = manager.restoreSession({
    sessionId: 's1', runStatus: 'running',
    runtimeFacts: { originalDeadlineAt: FUTURE() },
    expected: { principalId: 'p2', committeeId: 'c2', membershipId: 'm2', workId: 'w2', manifestId: 'cmf-2' },
  });
  assert.equal(mismatch.mode, 'quarantine');
  assert.ok(mismatch.reasons.includes('PRINCIPAL_MISMATCH'));
  assert.ok(mismatch.reasons.includes('COMMITTEE_MISMATCH'));
  assert.ok(mismatch.reasons.includes('MEMBERSHIP_MISMATCH'));
  assert.ok(mismatch.reasons.includes('WORK_ID_MISMATCH'));
  assert.ok(mismatch.reasons.includes('CONTEXT_MANIFEST_ID_MISMATCH'));
  const ledgerBad = manager.restoreSession({
    sessionId: 's1', runStatus: 'running',
    runtimeFacts: { originalDeadlineAt: FUTURE(), ledger: { settled: [], dispatchStarted: ['mreq-r1-1'] } },
  });
  assert.ok(ledgerBad.reasons.includes('LEDGER_DISPATCH_UNSETTLED'));
  const journalBad = manager.restoreSession({
    sessionId: 's1', runStatus: 'running',
    runtimeFacts: { originalDeadlineAt: FUTURE(), journal: [{ invocationId: 'inv-1', status: 'started' }] },
  });
  assert.ok(journalBad.reasons.includes('TOOL_JOURNAL_UNSETTLED'));
  const contextBad = manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE(), contextOk: false } });
  assert.ok(contextBad.reasons.includes('CONTEXT_AUTHORITY_CHANGED'));
});

test('CP11：Model Turn dispatch_started / response_received 拒绝恢复', (t) => {
  const { store, manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: FUTURE() });
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'dispatch_started' });
  assert.ok(manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: FUTURE() } }).reasons.includes('MODEL_TURN_DISPATCH_STARTED'));
});

test('CP12：Snapshot 超限拒绝保存（不静默截断）', (t) => {
  const { manager } = setup(t);
  const huge = [{ role: 'user', content: 'x'.repeat(600 * 1024) }];
  assert.throws(() => manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: huge, deadlineAt: FUTURE() }),
    /超过上限/);
});

test('CP13：Snapshot/Hash/Action 引用缺一不可（Hash 非法/缺失、Snapshot 缺失、无 pendingAction 的 Action 绑定）', (t) => {
  const { store, manager } = setup(t);
  const snap = [{ role: 'user', content: 'x' }];
  const h = snapHash(snap);
  const base = {
    schemaVersion: 4, checkpointId: 'c1', sessionId: 's1', runId: 'r1', turn: 1, state: 'ready',
    conversationSnapshot: snap, conversationHash: h, snapshotHash: h,
    engineBuildHash: 'build-1', pendingAction: null, deadlineAt: FUTURE(),
  };
  assert.equal(manager.validateCheckpoint(base).ok, true);
  assert.ok(manager.validateCheckpoint({ ...base, snapshotHash: null }).reasons.includes('SNAPSHOT_HASH_MISSING'));
  assert.ok(manager.validateCheckpoint({ ...base, snapshotHash: 'abc' }).reasons.includes('SNAPSHOT_HASH_INVALID'));
  assert.ok(manager.validateCheckpoint({ ...base, conversationHash: null }).reasons.includes('CONVERSATION_HASH_MISSING'));
  assert.ok(manager.validateCheckpoint({ ...base, conversationHash: 'xyz' }).reasons.includes('CONVERSATION_HASH_INVALID'));
  assert.ok(manager.validateCheckpoint({ ...base, conversationSnapshot: null }).reasons.includes('SNAPSHOT_MISSING'));
  assert.ok(manager.validateCheckpoint({ ...base, conversationSnapshot: null, snapshotHash: null }).reasons.includes('CONVERSATION_SNAPSHOT_MISSING'));

  const action = { type: 'final', text: 'done' };
  const saved = store.saveActionSnapshot({
    requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1,
    action, responseHash: sha256('resp'), engineBuildHash: 'build-1',
  });
  const cp = manager.save({
    sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: snap, deadlineAt: FUTURE(),
    actionSnapshotId: saved.snapshotId, actionHash: saved.actionHash, responseHash: saved.responseHash,
  });
  assert.equal(manager.validateCheckpoint(cp, { runStatus: 'running' }).ok, true);
  assert.ok(manager.validateCheckpoint({ ...cp, responseHash: 'f'.repeat(64) }).reasons.includes('ACTION_SNAPSHOT_RESPONSE_MISMATCH'));
  assert.ok(manager.validateCheckpoint({ ...cp, actionHash: 'e'.repeat(64) }).reasons.includes('ACTION_SNAPSHOT_HASH_MISMATCH'));
  assert.ok(manager.validateCheckpoint({ ...cp, actionSnapshotId: 'act-missing' }).reasons.includes('ACTION_SNAPSHOT_MISSING'));
});

// POC-12.8：Session Integrity 深层关系、内容 Hash 与引用一致性校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgentSessionStore } from '../../src/agent-engine/index.mjs';
import { canonicalJson } from '../../src/agent-engine/contracts/canonical-json.mjs';

function sha(t) { return crypto.createHash('sha256').update(String(t), 'utf8').digest('hex'); }
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deep-integrity-'));
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  t.after(() => { try { store.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return store;
}
function seed(store, { sessionId = 's1', principalId = 'p1', committeeId = 'c1', runId = 'r1' } = {}) {
  const now = new Date().toISOString();
  store.upsertSession({ sessionId, agentPrincipalId: principalId, committeeId, status: 'active', currentRunId: runId, createdAt: now, updatedAt: now });
  const snap = [{ role: 'user', content: 'hello' }];
  const snapHash = sha(JSON.stringify(snap));
  const action = { type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'c1' };
  const actionHash = sha(canonicalJson(action));
  const responseHash = sha('response');
  const act = store.saveActionSnapshot({ snapshotId: `act-${sessionId}`, requestId: `mreq-${runId}-1`, sessionId, runId, turn: 1, action, responseHash, engineBuildHash: 'b'.repeat(64) });
  const cp = store.saveCheckpoint({
    sessionId, runId, turn: 1, state: 'ready', agentPrincipalId: principalId, committeeId,
    conversationSnapshot: snap, conversationHash: snapHash, snapshotHash: snapHash,
    pendingAction: { requestId: `mreq-${runId}-1`, turn: 1, action, actionHash },
    actionSnapshotId: act.snapshotId, actionHash: act.actionHash, responseHash: act.responseHash,
    engineBuildHash: 'b'.repeat(64), deadlineAt: Date.now() + 60000,
  });
  store.upsertSession({ sessionId, agentPrincipalId: principalId, committeeId, status: 'active', currentRunId: runId, lastCheckpointId: cp.checkpointId, createdAt: now, updatedAt: now });
  store.appendEvent({ sessionId, runId, eventType: 'AgentRunStarted', payload: {} });
  store.appendEvent({ sessionId, runId, eventType: 'AgentModelRequestDispatched', payload: { requestId: `mreq-${runId}-1` } });
  store.upsertModelTurn({ requestId: `mreq-${runId}-1`, sessionId, runId, turn: 1, state: 'action_persisted', actionSnapshotId: act.snapshotId, actionHash: act.actionHash, responseHash: act.responseHash, engineBuildHash: 'b'.repeat(64) });
  return { cp, act, actionHash, snapHash };
}

test('SID1：Checkpoint 跨 Session / 跨 Run / 主体不匹配可被检出', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's1' });
  seed(store, { sessionId: 's2', runId: 'r2' });
  const raw = store.__rawDatabaseForTests;
  raw.exec("DROP TRIGGER agent_checkpoint_no_update");
  raw.exec("UPDATE agent_checkpoint SET session_id='s2', agent_principal_id='p2', committee_id='c1', run_id='r2' WHERE checkpoint_id=(SELECT last_checkpoint_id FROM agent_session WHERE session_id='s1')");
  const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  const types = r.problems.map((p) => p.type);
  assert.ok(types.includes('CHECKPOINT_CROSS_SESSION') || types.includes('CHECKPOINT_PRINCIPAL_MISMATCH') || types.includes('CHECKPOINT_RUN_MISMATCH'), JSON.stringify(types));
});

test('SID2：Checkpoint JSON 被修改而 Hash 列未改 → 实际 SHA-256 检出', (t) => {
  const store = setup(t);
  seed(store);
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  raw.exec("UPDATE agent_checkpoint SET conversation_snapshot_json='[{\"role\":\"user\",\"content\":\"tampered\"}]' WHERE session_id='s1'");
  const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'CONVERSATION_HASH_MISMATCH' || p.type === 'SNAPSHOT_HASH_MISMATCH'));
});

test('SID3：Action Snapshot 内容被修改 → 重算 Action Hash 检出', (t) => {
  const store = setup(t);
  seed(store);
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_action_snapshot_no_update');
  raw.exec("UPDATE agent_action_snapshot SET action_json='{\"type\":\"final\"}' WHERE session_id='s1'");
  const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_CONTENT_MISMATCH' || p.type === 'ACTION_SNAPSHOT_HASH_MISMATCH'));
});

test('SID4：Model Turn 指向错误 Action Snapshot / Turn / Request 可被检出', (t) => {
  const store = setup(t);
  seed(store);
  const raw = store.__rawDatabaseForTests;
  raw.exec("UPDATE agent_model_turn SET action_snapshot_id='act-wrong' WHERE request_id='mreq-r1-1'");
  let r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'MISSING_TURN_ACTION_SNAPSHOT' || p.type === 'TURN_ACTION_SNAPSHOT_MISMATCH'));
  raw.exec("UPDATE agent_model_turn SET action_snapshot_id='act-s1', turn=9 WHERE request_id='mreq-r1-1'");
  r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'TURN_ACTION_SNAPSHOT_MISMATCH'));
});

test('SID5：Event Sequence 缺号可检出；范围外异常不泄漏', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's1', principalId: 'p1' });
  seed(store, { sessionId: 's2', principalId: 'p2', runId: 'r2' });
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_event_no_update');
  raw.exec("UPDATE agent_event SET sequence=3 WHERE session_id='s1' AND sequence=2");
  const scoped = store.checkIntegrity({ principalId: 'p2', committeeId: 'c1' });
  assert.equal(scoped.ok, true);
  assert.equal(JSON.stringify(scoped).includes('s1'), false);
  const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'EVENT_SEQUENCE_GAP_OR_DUPLICATE'));
});

test('SID6：数据库不可读返回 unavailable（ok=null）', (t) => {
  const store = setup(t);
  seed(store);
  store.close();
  const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.equal(r.status, 'unavailable');
  assert.equal(r.ok, null);
});

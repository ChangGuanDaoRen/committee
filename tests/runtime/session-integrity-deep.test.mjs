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

test('SID7：action_persisted / action_applied 的 Action Snapshot 引用不能为 null/空字符串', (t) => {
  const store = setup(t);
  seed(store);
  const raw = store.__rawDatabaseForTests;
  for (const bad of [null, '']) {
    raw.exec(`UPDATE agent_model_turn SET state='action_persisted', action_snapshot_id=${bad === null ? 'NULL' : "''"} WHERE request_id='mreq-r1-1'`);
    const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
    assert.ok(r.problems.some((p) => p.type === 'TURN_REQUIRED_ACTION_SNAPSHOT_MISSING'), JSON.stringify(r.problems));
  }
  raw.exec("UPDATE agent_model_turn SET state='action_applied', action_snapshot_id=NULL WHERE request_id='mreq-r1-1'");
  const r2 = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r2.problems.some((p) => p.type === 'TURN_REQUIRED_ACTION_SNAPSHOT_MISSING'));
  // Checkpoint 有 pendingAction 但 action_snapshot_id 被清空
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  raw.exec("UPDATE agent_checkpoint SET action_snapshot_id=NULL WHERE session_id='s1'");
  const r3 = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r3.problems.some((p) => p.type === 'CHECKPOINT_ACTION_SNAPSHOT_MISSING'), JSON.stringify(r3.problems));
});

test('SID8：Checkpoint 内容与 Hash 缺一不可；空/非法 Hash 不得静默通过', (t) => {
  const store = setup(t);
  seed(store);
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  const cpId = raw.prepare("SELECT last_checkpoint_id FROM agent_session WHERE session_id='s1'").get().last_checkpoint_id;
  const cases = [
    ["UPDATE agent_checkpoint SET conversation_hash='' WHERE checkpoint_id=?", 'CONVERSATION_HASH_MISSING'],
    ["UPDATE agent_checkpoint SET snapshot_hash='' WHERE checkpoint_id=?", 'SNAPSHOT_HASH_MISSING'],
    ["UPDATE agent_checkpoint SET conversation_hash='abc' WHERE checkpoint_id=?", 'CONVERSATION_HASH_INVALID'],
    ["UPDATE agent_checkpoint SET snapshot_hash='xyz' WHERE checkpoint_id=?", 'SNAPSHOT_HASH_INVALID'],
    ["UPDATE agent_checkpoint SET conversation_snapshot_json=NULL WHERE checkpoint_id=?", 'CONVERSATION_SNAPSHOT_MISSING'],
    ["UPDATE agent_checkpoint SET engine_build_hash=NULL WHERE checkpoint_id=?", 'CHECKPOINT_ENGINE_BUILD_MISSING'],
    ["UPDATE agent_checkpoint SET pending_action_hash='' WHERE checkpoint_id=?", 'PENDING_ACTION_HASH_MISSING'],
    ["UPDATE agent_checkpoint SET pending_action_hash='abc' WHERE checkpoint_id=?", 'PENDING_ACTION_HASH_INVALID'],
    ["UPDATE agent_checkpoint SET action_hash='' WHERE checkpoint_id=?", 'ACTION_HASH_MISSING'],
    ["UPDATE agent_checkpoint SET response_hash='abc' WHERE checkpoint_id=?", 'RESPONSE_HASH_INVALID'],
  ];
  // restore valid baseline before each case
  const orig = raw.prepare('SELECT * FROM agent_checkpoint WHERE checkpoint_id=?').get(cpId);
  const restoreSql = `UPDATE agent_checkpoint SET conversation_snapshot_json=?, conversation_hash=?, snapshot_hash=?, engine_build_hash=?, pending_action_hash=?, action_hash=?, response_hash=? WHERE checkpoint_id=?`;
  for (const [sql, expected] of cases) {
    raw.prepare(restoreSql).run(orig.conversation_snapshot_json, orig.conversation_hash, orig.snapshot_hash, orig.engine_build_hash,
      orig.pending_action_hash, orig.action_hash, orig.response_hash, cpId);
    raw.prepare(sql).run(cpId);
    const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
    assert.ok(r.problems.some((p) => p.type === expected), `${expected} not in ${JSON.stringify(r.problems)}`);
  }
  // Snapshot 存在但两个 Hash 都缺失
  raw.prepare('UPDATE agent_checkpoint SET conversation_snapshot_json=?, conversation_hash=NULL, snapshot_hash=NULL, engine_build_hash=? WHERE checkpoint_id=?')
    .run(orig.conversation_snapshot_json, orig.engine_build_hash, cpId);
  const both = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(both.problems.some((p) => p.type === 'CONVERSATION_HASH_MISSING'));
  assert.ok(both.problems.some((p) => p.type === 'SNAPSHOT_HASH_MISSING'));
});

test('SID9：畸形 Checkpoint / Action Snapshot / Pending Action JSON 返回稳定问题且不抛异常', (t) => {
  const store = setup(t);
  seed(store);
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  raw.exec('DROP TRIGGER agent_action_snapshot_no_update');
  raw.exec("UPDATE agent_checkpoint SET conversation_snapshot_json='{broken' WHERE session_id='s1'");
  let r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'CONVERSATION_SNAPSHOT_INVALID_JSON'));
  raw.exec("UPDATE agent_checkpoint SET pending_action_json='{broken' WHERE session_id='s1'");
  r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'PENDING_ACTION_INVALID_JSON'));
  raw.exec("UPDATE agent_action_snapshot SET action_json='{broken' WHERE session_id='s1'");
  r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_INVALID_JSON'));
  assert.equal(r.status, 'ok');
  assert.equal(r.ok, false);
});

test('SID10：Checkpoint ↔ Action Snapshot 的 Request/Turn/Response/Build 绑定错误可检出', (t) => {
  const store = setup(t);
  seed(store);
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  raw.exec('DROP TRIGGER agent_action_snapshot_no_update');
  const cp = raw.prepare("SELECT * FROM agent_checkpoint WHERE session_id='s1'").get();
  const act = raw.prepare("SELECT * FROM agent_action_snapshot WHERE session_id='s1'").get();

  // Request ID 不一致
  const pending = JSON.parse(cp.pending_action_json);
  raw.prepare('UPDATE agent_checkpoint SET pending_action_json=? WHERE checkpoint_id=?').run(JSON.stringify({ ...pending, requestId: 'mreq-other' }), cp.checkpoint_id);
  let r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_REQUEST_MISMATCH'), JSON.stringify(r.problems));
  raw.prepare('UPDATE agent_checkpoint SET pending_action_json=? WHERE checkpoint_id=?').run(cp.pending_action_json, cp.checkpoint_id);

  // Turn 不一致
  raw.prepare('UPDATE agent_checkpoint SET pending_action_turn=9 WHERE checkpoint_id=?').run(cp.checkpoint_id);
  r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_TURN_MISMATCH'));
  raw.prepare('UPDATE agent_checkpoint SET pending_action_turn=? WHERE checkpoint_id=?').run(cp.pending_action_turn, cp.checkpoint_id);

  // Response Hash 不一致
  raw.prepare('UPDATE agent_checkpoint SET response_hash=? WHERE checkpoint_id=?').run('f'.repeat(64), cp.checkpoint_id);
  r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_RESPONSE_MISMATCH'));
  raw.prepare('UPDATE agent_checkpoint SET response_hash=? WHERE checkpoint_id=?').run(cp.response_hash, cp.checkpoint_id);

  // Build Hash 不一致
  raw.prepare('UPDATE agent_checkpoint SET engine_build_hash=? WHERE checkpoint_id=?').run('c'.repeat(64), cp.checkpoint_id);
  r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_BUILD_MISMATCH'));
  raw.prepare('UPDATE agent_checkpoint SET engine_build_hash=? WHERE checkpoint_id=?').run(cp.engine_build_hash, cp.checkpoint_id);

  // Action Snapshot Session/Run 不一致
  raw.prepare("UPDATE agent_action_snapshot SET run_id='r-other' WHERE snapshot_id=?").run(act.snapshot_id);
  r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_REFERENCE_MISMATCH'));
  assert.ok(r.problems.some((p) => p.type === 'TURN_ACTION_SNAPSHOT_MISMATCH'));
});

test('SID11：范围外畸形 JSON 不泄露到局部结果', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's1', principalId: 'p1', runId: 'r1' });
  seed(store, { sessionId: 's2', principalId: 'p2', runId: 'r2' });
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_checkpoint_no_update');
  raw.exec("UPDATE agent_checkpoint SET conversation_snapshot_json='{broken' WHERE session_id='s1'");
  const other = store.checkIntegrity({ principalId: 'p2', committeeId: 'c1' });
  assert.equal(other.ok, true);
  assert.equal(JSON.stringify(other).includes('s1'), false);
  assert.equal(JSON.stringify(other).includes('INVALID_JSON'), false);
});

test('SID12：Action Snapshot 跨 Session 引用（同范围）可被检出', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's1', principalId: 'p1', runId: 'r1' });
  seed(store, { sessionId: 's2', principalId: 'p1', runId: 'r2' });
  const raw = store.__rawDatabaseForTests;
  raw.exec('DROP TRIGGER agent_action_snapshot_no_update');
  raw.exec("UPDATE agent_action_snapshot SET session_id='s2' WHERE session_id='s1'");
  const r = store.checkIntegrity({ principalId: 'p1', committeeId: 'c1' });
  assert.ok(r.problems.some((p) => p.type === 'ACTION_SNAPSHOT_REFERENCE_MISMATCH'), JSON.stringify(r.problems));
});

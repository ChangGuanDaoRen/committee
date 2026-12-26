// POC-12.6：Action Snapshot / Model Turn 不可变绑定与状态机。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { canonicalJson } from '../../src/agent-engine/contracts/canonical-json.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgentSessionStore, createCheckpointManager } from '../../src/agent-engine/index.mjs';

function sha256(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'action-binding-'));
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  t.after(() => { try { store.close(); } catch { /* ignore */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return store;
}
const action = { type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'c1' };
const responseHash = sha256('response');
const build = 'a'.repeat(64);

test('ASB1：同 Request ID 不同 Action / Response / Run / Turn / Engine Build 均冲突', (t) => {
  const store = setup(t);
  const base = { snapshotId: 'act-fixed', requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, action, responseHash, engineBuildHash: build };
  store.saveActionSnapshot(base);
  assert.throws(() => store.saveActionSnapshot({ ...base, action: { ...action, args: { path: 'b.md' } } }), (e) => e.code === 'ACTION_SNAPSHOT_CONFLICT');
  assert.throws(() => store.saveActionSnapshot({ ...base, responseHash: sha256('other') }), (e) => e.code === 'ACTION_SNAPSHOT_CONFLICT');
  assert.throws(() => store.saveActionSnapshot({ ...base, runId: 'r2' }), (e) => e.code === 'ACTION_SNAPSHOT_CONFLICT');
  assert.throws(() => store.saveActionSnapshot({ ...base, turn: 2 }), (e) => e.code === 'ACTION_SNAPSHOT_CONFLICT');
  assert.throws(() => store.saveActionSnapshot({ ...base, engineBuildHash: 'b'.repeat(64) }), (e) => e.code === 'ACTION_SNAPSHOT_CONFLICT');
  // 完全一致才 Replay
  const replay = store.saveActionSnapshot(base);
  assert.equal(replay.snapshotId, 'act-fixed');
});

test('ASB2：Model Turn 不可变绑定冲突与严格状态机', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'dispatch_started', engineBuildHash: build });
  assert.throws(() => store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's2', runId: 'r1', turn: 1, state: 'response_received' }), /sessionId/);
  assert.throws(() => store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r2', turn: 1, state: 'response_received' }), /runId/);
  assert.throws(() => store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 2, state: 'response_received' }), /turn/);
  assert.throws(() => store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'response_received', engineBuildHash: 'b'.repeat(64) }), /engineBuildHash/);
  // 合法推进
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'response_received', responseHash, engineBuildHash: build });
  // 跳过 action_persisted 直接 action_applied 非法
  assert.throws(() => store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'action_applied' }), /非法 Model Turn 状态转移/);
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'action_persisted' });
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'action_applied' });
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'settled' });
  // 终态不可覆盖
  assert.throws(() => store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'failed' }), /终态/);
});

test('ASB3：Checkpoint 引用的 Action Snapshot Request/Session/Run/Turn/Hash 不一致拒绝恢复', async (t) => {
  const store = setup(t);
  // 直接构造一个篡改的 Checkpoint 数据用于 manager 校验（通过 store 原始数据库插入）
  const db = store.__rawDatabaseForTests;
  const snap = [{ role: 'user', content: 'x' }];
  const snapshotHash = sha256(JSON.stringify(snap));
  const saved = store.saveActionSnapshot({ snapshotId: 'act-1', requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, action, responseHash, engineBuildHash: build });
  const actionHash = saved.actionHash;
  const pendingAction = { requestId: 'mreq-r1-1', turn: 1, action, actionHash };
  const now = new Date().toISOString();
  const deadline = Date.now() + 60000;
  db.prepare(`INSERT INTO agent_session (session_id, agent_principal_id, committee_id, status, session_version, created_at, updated_at) VALUES ('s1','p1','c1','active',1,?,?)`).run(now, now);
  db.prepare(`INSERT INTO agent_checkpoint (checkpoint_id, schema_version, session_id, run_id, turn, state, conversation_hash, conversation_snapshot_json, snapshot_hash, completed_tool_ids_json, settled_model_request_ids_json, unsettled_model_request_ids_json, pending_tool_invocation_ids_json, pending_action_json, pending_action_hash, pending_action_turn, action_snapshot_id, action_hash, response_hash, budget_json, deadline_at, engine_build_hash, created_at) VALUES ('cp-1',3,'s1','r1',1,'ready',?,?,?,'[]','[]','[]','[]',?,?,?, 'act-1', ?, ?, '{}', ?, ?, ?)`).run(
    snapshotHash, JSON.stringify(snap), snapshotHash, JSON.stringify(pendingAction), sha256(canonicalJson(pendingAction)), 1, actionHash, responseHash, deadline, build, now);
  store.upsertModelTurn({ requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1, state: 'action_persisted', actionSnapshotId: saved.snapshotId, actionHash, responseHash, engineBuildHash: build });
  const manager = createCheckpointManager({ store, engineBuildHash: build });
  assert.equal(manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: deadline } }).mode, 'resume');
  db.exec('DROP TRIGGER agent_checkpoint_no_update');
  db.exec("UPDATE agent_checkpoint SET action_snapshot_id = 'act-other' WHERE checkpoint_id = 'cp-1'");
  const bad = manager.restoreSession({ sessionId: 's1', runStatus: 'running', runtimeFacts: { originalDeadlineAt: deadline } });
  assert.equal(bad.mode, 'quarantine');
  assert.ok(bad.reasons.includes('ACTION_SNAPSHOT_MISSING'));
});

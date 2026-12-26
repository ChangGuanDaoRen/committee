// POC-12.7：Model Turn 结果证据不可变（已确定字段不可覆盖，仅 null → 确定值允许补充）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgentSessionStore } from '../../src/agent-engine/index.mjs';

function sha(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-turn-imm-'));
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  t.after(() => { try { store.close(); } catch { /* ignore */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return store;
}
const base = { requestId: 'mreq-r1-1', sessionId: 's1', runId: 'r1', turn: 1 };
const usage = { inputTokens: 10, outputTokens: 5 };
const settledAt = '2026-12-22T00:00:00.000Z';

function advance(store, patch = {}, state = 'action_persisted') {
  return store.upsertModelTurn({ ...base, state, ...patch });
}

test('MTI1：response_received 后不同 responseHash 推进到 action_persisted 必须拒绝', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'response_received', responseHash: sha('a') });
  assert.throws(() => advance(store, { responseHash: sha('b') }), (e) => e.code === 'MODEL_TURN_CONFLICT');
  assert.equal(advance(store, { responseHash: sha('a') }).responseHash, sha('a'));
});

test('MTI2：responseRef 已确定后替换必须拒绝', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'response_received', responseRef: 'resp-ref-1' });
  assert.throws(() => advance(store, { responseRef: 'resp-ref-2' }), (e) => e.code === 'MODEL_TURN_CONFLICT');
});

test('MTI3：providerResultState 已确定后改写必须拒绝', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'response_received', providerResultState: 'completed' });
  assert.throws(() => advance(store, { providerResultState: 'failed' }), (e) => e.code === 'MODEL_TURN_CONFLICT');
});

test('MTI4：actionSnapshotId 与 actionHash 已确定后替换必须拒绝', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'action_persisted', actionSnapshotId: 'act-1', actionHash: sha('act') });
  assert.throws(() => advance(store, { actionSnapshotId: 'act-2' }, 'action_applied'), (e) => e.code === 'MODEL_TURN_CONFLICT');
  assert.throws(() => advance(store, { actionHash: sha('other') }, 'action_applied'), (e) => e.code === 'MODEL_TURN_CONFLICT');
});

test('MTI5：已保存 Usage 被修改必须拒绝（规范化比较）', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'response_received', usage });
  assert.throws(() => advance(store, { usage: { inputTokens: 99, outputTokens: 5 } }), (e) => e.code === 'MODEL_TURN_CONFLICT');
  assert.equal(advance(store, { usage: { inputTokens: 10, outputTokens: 5 } }).usage.inputTokens, 10);
});

test('MTI6：已保存 settledAt 被改写必须拒绝', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'settled', settledAt });
  assert.throws(() => store.upsertModelTurn({ ...base, state: 'settled', settledAt: '2026-12-23T00:00:00.000Z' }), (e) => e.code === 'MODEL_TURN_CONFLICT' || e.code === 'MODEL_TURN_TERMINAL');
});

test('MTI7：合法的 null → 确定值补充仍可完成，历史证据不被覆盖', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'dispatch_started' });
  let row = advance(store, { responseHash: sha('r'), responseRef: 'ref-1', providerResultState: 'completed', usage }, 'response_received');
  assert.equal(row.responseHash, sha('r'));
  assert.equal(row.responseRef, 'ref-1');
  row = advance(store, { actionSnapshotId: 'act-1', actionHash: sha('act') }, 'action_persisted');
  assert.equal(row.responseHash, sha('r'), '历史证据不被覆盖');
  assert.equal(row.actionSnapshotId, 'act-1');
  row = advance(store, {}, 'action_applied');
  row = store.upsertModelTurn({ ...base, state: 'settled', settledAt });
  assert.equal(row.state, 'settled');
  assert.equal(row.responseRef, 'ref-1');
});

test('MTI8：终态不可覆盖', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'settled', responseHash: sha('r') });
  assert.throws(() => advance(store, { responseHash: sha('other') }), (e) => e.code === 'MODEL_TURN_TERMINAL' || e.code === 'MODEL_TURN_CONFLICT');
});

test('MTI9：并发更新只产生一个一致的 Model Turn 事实', (t) => {
  const store = setup(t);
  store.upsertModelTurn({ ...base, state: 'dispatch_started' });
  const results = [sha('a'), sha('b'), sha('c'), sha('d')].map((h) => {
    try { advance(store, { responseHash: h, responseRef: 'ref-' + h.slice(0, 4) }, 'response_received'); return 'ok'; }
    catch (e) { return e.code; }
  });
  assert.equal(results.filter((x) => x === 'ok').length, 1);
  const row = store.getModelTurn(base.requestId);
  assert.ok(['a', 'b', 'c', 'd'].some((x) => row.responseHash === sha(x)));
  assert.equal(row.responseRef.startsWith('ref-'), true);
});

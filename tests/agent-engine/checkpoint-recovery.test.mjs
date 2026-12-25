import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgentSessionStore, createAgentSession, createCheckpointManager } from '../../src/agent-engine/index.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-checkpoint-'));
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  const manager = createCheckpointManager({ store, engineBuildHash: 'build-1' });
  store.upsertSession(createAgentSession({ sessionId: 's1', agentPrincipalId: 'p1', committeeId: 'c1' }));
  t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, manager };
}

test('CP1：Checkpoint 保存并可按 Session 读取', (t) => {
  const { store, manager } = setup(t);
  const c = manager.save({ sessionId: 's1', runId: 'r1', turn: 2, state: 'ready', completedToolCallIds: ['t1'], settledModelRequestIds: ['m1'] });
  assert.equal(c.turn, 2);
  assert.equal(store.latestCheckpoint('s1').checkpointId, c.checkpointId);
});

test('CP2：已 DISPATCHED 未结算 → quarantine；已完成可恢复', (t) => {
  const { manager } = setup(t);
  manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', completedToolCallIds: ['t1'], conversationSnapshot: [{ role: 'user', content: 'x' }] });
  assert.equal(manager.evaluate({ sessionId: 's1', runStatus: 'running' }).mode, 'resume');
  manager.save({ sessionId: 's1', runId: 'r1', turn: 2, state: 'processing_tool_result', unsettledRequestIds: ['m2'], conversationSnapshot: [{ role: 'user', content: 'x' }] });
  const e = manager.evaluate({ sessionId: 's1', runStatus: 'running' });
  assert.equal(e.mode, 'quarantine');
  assert.ok(e.reasons.includes('UNSETTLED_MODEL_REQUESTS'));
});

test('CP3：Build 变化 / 已取消 / Hash 不匹配拒绝恢复', (t) => {
  const { manager } = setup(t);
  manager.save({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationHash: 'hash-a', conversationSnapshot: [{ role: 'user', content: 'x' }] });
  assert.ok(manager.evaluate({ sessionId: 's1', runStatus: 'running', conversationHash: 'hash-b' }).reasons.includes('CONVERSATION_HASH_MISMATCH'));
  assert.ok(manager.evaluate({ sessionId: 's1', runStatus: 'cancelled' }).reasons.includes('RUN_CANCELLED'));
  const other = createCheckpointManager({ store: { latestCheckpoint: () => ({ engineBuildHash: 'build-2', unsettledRequestIds: [], completedToolCallIds: [], state: 'ready' }) }, engineBuildHash: 'build-1' });
  assert.ok(other.evaluate({ sessionId: 's1', runStatus: 'running' }).reasons.includes('ENGINE_BUILD_MISMATCH'));
});


test('CP4：Checkpoint 跨进程重开后仍可读取，并保持 Hash/Budget', (t) => {
  const { dir, store, manager } = setup(t);
  manager.save({ sessionId: 's1', runId: 'r1', turn: 3, state: 'ready', conversationHash: 'h-3', completedToolCallIds: ['a'], budgetSnapshot: { maxModelRequests: 4 }, deadlineAt: 1700000000000 });
  store.close();
  const reopened = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  const cp = reopened.latestCheckpoint('s1');
  assert.equal(cp.turn, 3);
  assert.equal(cp.conversationHash, 'h-3');
  assert.deepEqual(cp.completedToolCallIds, ['a']);
  assert.equal(cp.budgetSnapshot.maxModelRequests, 4);
  reopened.close();
});


test('CP5：restoreSession 返回真实 Conversation/IDs，缺 Snapshot 拒绝', (t) => {
  const { manager } = setup(t);
  manager.save({ sessionId: 's1', runId: 'r1', turn: 2, state: 'ready', completedToolCallIds: ['t1'], conversationSnapshot: [{ role: 'user', content: 'hello' }] });
  const r = manager.restoreSession({ sessionId: 's1', runStatus: 'running' });
  assert.equal(r.mode, 'resume');
  assert.equal(r.resumeFrom.conversation[0].content, 'hello');
  assert.deepEqual(r.resumeFrom.completedToolCallIds, ['t1']);
  manager.save({ sessionId: 's1', runId: 'r1', turn: 3, state: 'ready' });
  assert.equal(manager.restoreSession({ sessionId: 's1', runStatus: 'running' }).reasons.includes('NO_CONVERSATION_SNAPSHOT'), true);
});

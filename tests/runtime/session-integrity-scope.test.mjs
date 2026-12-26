// POC-12.7：Session Integrity 范围语义（多 Principal / 多 Committee / 只读 / unavailable）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openAgentSessionStore } from '../../src/agent-engine/index.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-scope-'));
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  t.after(() => { try { store.close(); } catch { /* ignore */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return store;
}

function seed(store, { sessionId, principalId, committeeId, withCheckpoint = true }) {
  const now = new Date().toISOString();
  store.upsertSession({ sessionId, agentPrincipalId: principalId, committeeId, status: 'active', createdAt: now, updatedAt: now });
  store.appendEvent({ sessionId, runId: 'r-' + sessionId, eventType: 'e', payload: { x: 1 } });
  store.appendEvent({ sessionId, runId: 'r-' + sessionId, eventType: 'e', payload: { x: 2 } });
  if (withCheckpoint) {
    const snap = [{ role: 'user', content: 'x' }];
    const h = crypto.createHash('sha256').update(JSON.stringify(snap)).digest('hex');
    store.saveCheckpoint({ sessionId, runId: 'r-' + sessionId, turn: 1, state: 'ready', conversationHash: h, conversationSnapshot: snap, snapshotHash: h, engineBuildHash: 'b'.repeat(64) });
  }
}

test('SIS1：局部范围计数与结论只对应当前 Principal + Committee', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's-a1', principalId: 'p-a', committeeId: 'c1' });
  seed(store, { sessionId: 's-a2', principalId: 'p-a', committeeId: 'c1' });
  seed(store, { sessionId: 's-a3', principalId: 'p-a', committeeId: 'c2' });
  seed(store, { sessionId: 's-b1', principalId: 'p-b', committeeId: 'c1' });
  const r = store.checkIntegrity({ principalId: 'p-a', committeeId: 'c1' });
  assert.equal(r.scope, 'scoped');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'ok');
  assert.equal(r.sessionCount, 2);
  assert.equal(r.eventCount, 4);
  assert.equal(r.checkpointCount, 2);
  assert.equal(r.problems.length, 0);
});

test('SIS2：其他主体/委员会数据异常不影响局部结论，且不泄露异常归属', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's-a1', principalId: 'p-a', committeeId: 'c1' });
  seed(store, { sessionId: 's-b1', principalId: 'p-b', committeeId: 'c1', withCheckpoint: false });
  // 破坏其他主体的 Session 完整性（指向不存在的 checkpoint）
  const raw = store.__rawDatabaseForTests;
  raw.exec("UPDATE agent_session SET last_checkpoint_id='cp-missing' WHERE session_id='s-b1'");
  const globalReport = store.checkIntegrity();
  assert.equal(globalReport.scope, 'global');
  assert.equal(globalReport.ok, false);
  assert.equal(globalReport.problems.some((p) => p.type === 'MISSING_CHECKPOINT'), true);
  const scoped = store.checkIntegrity({ principalId: 'p-a', committeeId: 'c1' });
  assert.equal(scoped.scope, 'scoped');
  assert.equal(scoped.ok, true);
  assert.equal(scoped.sessionCount, 1);
  assert.equal(JSON.stringify(scoped).includes('s-b1'), false, '局部结果不得包含其他主体 ID');
  assert.equal(JSON.stringify(scoped).includes('MISSING_CHECKPOINT'), false, '局部结果不得泄露全局异常');
});

test('SIS3：范围内异常可检出，且只读扫描不修复任何事实', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's-a1', principalId: 'p-a', committeeId: 'c1' });
  const raw = store.__rawDatabaseForTests;
  raw.exec("UPDATE agent_session SET last_checkpoint_id='cp-missing' WHERE session_id='s-a1'");
  const r = store.checkIntegrity({ principalId: 'p-a', committeeId: 'c1' });
  assert.equal(r.ok, false);
  assert.equal(r.problems.some((p) => p.type === 'MISSING_CHECKPOINT'), true);
  assert.equal(raw.prepare("SELECT last_checkpoint_id FROM agent_session WHERE session_id='s-a1'").get().last_checkpoint_id, 'cp-missing', '只读扫描不得修复');
});

test('SIS4：检查不可用时明确报告 unavailable（unknown ≠ ok）', (t) => {
  const store = setup(t);
  seed(store, { sessionId: 's-a1', principalId: 'p-a', committeeId: 'c1' });
  store.close();
  const r = store.checkIntegrity({ principalId: 'p-a', committeeId: 'c1' });
  assert.equal(r.status, 'unavailable');
  assert.equal(r.unavailable, true);
  assert.equal(r.ok, null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgentSessionStore, createAgentSession } from '../../src/agent-engine/index.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-session-'));
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

test('SS1：Session 持久化 + 版本递增 + 重开可读', (t) => {
  const { dir, store } = setup(t);
  const s = createAgentSession({ sessionId: 's1', agentPrincipalId: 'p1', committeeId: 'c1', workId: 'w1' });
  store.upsertSession(s);
  store.upsertSession({ ...s, status: 'completed' });
  const read = store.getSession('s1');
  assert.equal(read.status, 'completed');
  assert.equal(read.sessionVersion, 2);
  store.close();
  const again = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  assert.equal(again.getSession('s1').sessionVersion, 2);
  again.close();
});

test('SS2：事件追加、幂等、顺序与完整性', (t) => {
  const { store } = setup(t);
  store.upsertSession(createAgentSession({ sessionId: 's1', agentPrincipalId: 'p1', committeeId: 'c1' }));
  const a = store.appendEvent({ eventId: 'e1', sessionId: 's1', eventType: 'AgentRunStarted', payload: { x: 1 } });
  assert.equal(a.sequence, 1);
  const again = store.appendEvent({ eventId: 'e1', sessionId: 's1', eventType: 'AgentRunStarted', payload: { x: 1 } });
  assert.equal(again.idempotent, true);
  assert.throws(() => store.appendEvent({ eventId: 'e1', sessionId: 's1', eventType: 'AgentRunStarted', payload: { x: 2 } }), /冲突/);
  store.appendEvent({ sessionId: 's1', eventType: 'AgentRunCompleted', payload: {} });
  assert.equal(store.listEvents('s1').length, 2);
  assert.equal(store.checkIntegrity().ok, true);
});


test('SS3：Event / Checkpoint 数据库级 Append-only', (t) => {
  const { store } = setup(t);
  store.upsertSession(createAgentSession({ sessionId: 's1', agentPrincipalId: 'p1', committeeId: 'c1' }));
  store.appendEvent({ eventId: 'e1', sessionId: 's1', eventType: 'AgentRunStarted', payload: {} });
  store.saveCheckpoint({ sessionId: 's1', runId: 'r1', turn: 1, state: 'ready', conversationSnapshot: [] });
  const db = store.__rawDatabaseForTests;
  assert.throws(() => db.exec("UPDATE agent_event SET event_type='x' WHERE event_id='e1'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM agent_event WHERE event_id='e1'"), /append-only/);
  assert.throws(() => db.exec("UPDATE agent_checkpoint SET state='x'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM agent_checkpoint"), /append-only/);
});

// Runtime Run Store 测试（POC-04）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRunStore, RunStoreError } from '../../src/runtime/run-store.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

function open(t, prefix) {
  const dir = tmp(t, prefix);
  const store = openRunStore({ file: path.join(dir, 'runtime.db') });
  t.after(() => { try { store.close(); } catch { /* 已关闭 */ } });
  return store;
}

function requested(runId, over = {}) {
  return {
    runId,
    eventType: 'RunRequested',
    adapterId: 'fake',
    payload: {
      principalId: 'p-a', membershipId: 'm-1', committeeId: 'c-1',
      mandateIds: ['md-1'], organizationRevision: 3, policyVersion: 'v1',
      adapterId: 'fake', adapterVersion: '1.0.0',
      requestId: `req-${runId}`, requestFingerprint: `fp-${runId}`, text: 'hi',
      ...over,
    },
  };
}

test('RS1：RunRequested 写入并生成投影', (t) => {
  const s = open(t, 'committee-rs1-');
  s.appendEvent(requested('run-1'));
  const run = s.getRun('run-1');
  assert.equal(run.status, 'requested');
  assert.equal(run.principalId, 'p-a');
  assert.deepEqual(run.mandateIds, ['md-1']);
  assert.equal(run.organizationRevision, 3);
});

test('RS2：run_sequence 每个 Run 从 1 连续递增', (t) => {
  const s = open(t, 'committee-rs2-');
  s.appendEvent(requested('run-1'));
  s.appendEvent({ runId: 'run-1', eventType: 'RunQueued', payload: {} });
  s.appendEvent({ runId: 'run-1', eventType: 'RunDispatchStarted', payload: {} });
  const events = s.readRunEvents('run-1');
  assert.deepEqual(events.map((e) => e.runSequence), [1, 2, 3]);
  assert.equal(s.checkIntegrity().ok, true);
});

test('RS3：事件只追加，UPDATE/DELETE 被触发器拒绝', (t) => {
  const s = open(t, 'committee-rs3-');
  s.appendEvent(requested('run-1'));
  const db = s.__rawDatabaseForTests;
  assert.throws(() => db.run('UPDATE run_event SET event_type = ?', 'RunCompleted'));
  assert.throws(() => db.run('DELETE FROM run_event'));
});

test('RS4：同 idempotencyKey 同内容幂等', (t) => {
  const s = open(t, 'committee-rs4-');
  const input = { ...requested('run-1'), idempotencyKey: 'k1' };
  const a = s.appendEvent(input);
  const b = s.appendEvent(input);
  assert.equal(b.replayed, true);
  assert.equal(s.readRunEvents('run-1').length, 1);
  void a;
});

test('RS5：同 idempotencyKey 不同内容被拒绝', (t) => {
  const s = open(t, 'committee-rs5-');
  s.appendEvent({ ...requested('run-1'), idempotencyKey: 'k1' });
  assert.throws(() => s.appendEvent({
    ...requested('run-1', { text: 'CHANGED' }), idempotencyKey: 'k1',
  }), (e) => e.code === 'RUN_IDEMPOTENCY_CONFLICT');
});

test('RS6：未知事件类型被拒绝', (t) => {
  const s = open(t, 'committee-rs6-');
  assert.throws(() => s.appendEvent({
    runId: 'run-1', eventType: 'RunHacked', payload: {},
  }), (e) => e.code === 'RUN_EVENT_TYPE_UNKNOWN');
});

test('RS7：expectedStreamSequence 冲突被拒绝', (t) => {
  const s = open(t, 'committee-rs7-');
  s.appendEvent(requested('run-1'));
  assert.throws(() => s.appendEvent(requested('run-2'), { expectedStreamSequence: 0 }),
    (e) => e.code === 'RUN_SEQUENCE_CONFLICT');
});

test('RS8：投影重建后状态一致', (t) => {
  const s = open(t, 'committee-rs8-');
  s.appendEvent(requested('run-1'));
  s.appendEvent({ runId: 'run-1', eventType: 'RunQueued', payload: {} });
  s.appendEvent({ runId: 'run-1', eventType: 'RunDispatchStarted', payload: {} });
  s.appendEvent({ runId: 'run-1', eventType: 'RunAccepted', payload: { externalRunId: 'ext-1' } });
  s.appendEvent({ runId: 'run-1', eventType: 'RunStarted', payload: {} });
  s.appendEvent({ runId: 'run-1', eventType: 'RunCompleted', payload: { resultSummary: { textPreview: 'ok' } } });

  const before = s.getRun('run-1');
  assert.equal(before.status, 'completed');
  s.rebuildProjection();
  const after = s.getRun('run-1');
  assert.deepEqual(after, before);
});

test('RS9：投影与事件重放一致（不修改现有投影）', (t) => {
  const s = open(t, 'committee-rs9-');
  s.appendEvent(requested('run-1'));
  s.appendEvent({ runId: 'run-1', eventType: 'RunQueued', payload: {} });
  const result = s.verifyProjectionConsistency();
  assert.equal(result.ok, true, result.reason);
});

test('RS10：Outbox 状态机与查询', (t) => {
  const s = open(t, 'committee-rs10-');
  s.appendEvent(requested('run-1'));
  s.putOutbox({ commandId: 'disp-1', runId: 'run-1', adapterId: 'fake', payload: { a: 1 } });
  assert.equal(s.getOutbox('disp-1').state, 'pending');
  s.updateOutboxState('disp-1', 'dispatching', { bumpAttempts: true });
  assert.equal(s.getOutbox('disp-1').state, 'dispatching');
  assert.equal(s.getOutbox('disp-1').attempts, 1);
  s.updateOutboxState('disp-1', 'delivered', { bumpAttempts: true });
  assert.equal(s.listOutbox({ state: 'delivered' }).length, 1);
});

test('RS11：非法 Outbox 状态被拒绝', (t) => {
  const s = open(t, 'committee-rs11-');
  s.appendEvent(requested('run-1'));
  assert.throws(() => s.putOutbox({
    commandId: 'd', runId: 'run-1', adapterId: 'fake', payload: {}, state: 'nonsense',
  }), (e) => e.code === 'RUN_OUTBOX_INVALID_STATE');
});

test('RS12：Artifact 元数据与查询', (t) => {
  const s = open(t, 'committee-rs12-');
  s.appendEvent(requested('run-1'));
  const meta = s.attachArtifact({
    artifactId: 'art-1', runId: 'run-1', kind: 'result', mediaType: 'text/plain',
    sha256: 'abc', size: 3, storageRef: 'art-1.bin', classification: 'internal',
  });
  assert.equal(meta.artifactId, 'art-1');
  assert.equal(s.listArtifacts('run-1').length, 1);
});

test('RS13：outcome_unknown 被正确保存', (t) => {
  const s = open(t, 'committee-rs13-');
  s.appendEvent(requested('run-1'));
  s.appendEvent({ runId: 'run-1', eventType: 'RunDispatchStarted', payload: {} });
  s.appendEvent({ runId: 'run-1', eventType: 'RunOutcomeUnknown', payload: { errorCode: 'RUNTIME_START_UNCERTAIN' } });
  const run = s.getRun('run-1');
  assert.equal(run.status, 'outcome_unknown');
  assert.equal(run.errorCode, 'RUNTIME_START_UNCERTAIN');
});

test('RS14：高版本数据库拒绝打开', (t) => {
  const dir = tmp(t, 'committee-rs14-');
  const file = path.join(dir, 'runtime.db');
  const s1 = openRunStore({ file });
  s1.__rawDatabaseForTests.run('PRAGMA user_version = 999');
  s1.close();
  assert.throws(() => openRunStore({ file }), (e) => e.code === 'RUN_DB_SCHEMA_TOO_NEW');
});

test('RS15：多 Run 交错写入保持各自 sequence 连续', (t) => {
  const s = open(t, 'committee-rs15-');
  s.appendEvent(requested('run-a'));
  s.appendEvent(requested('run-b'));
  s.appendEvent({ runId: 'run-a', eventType: 'RunQueued', payload: {} });
  s.appendEvent({ runId: 'run-b', eventType: 'RunQueued', payload: {} });
  assert.deepEqual(s.readRunEvents('run-a').map((e) => e.runSequence), [1, 2]);
  assert.deepEqual(s.readRunEvents('run-b').map((e) => e.runSequence), [1, 2]);
  assert.equal(s.checkIntegrity().ok, true);
});

test('RS16：listRuns 支持按主体与状态过滤', (t) => {
  const s = open(t, 'committee-rs16-');
  s.appendEvent(requested('run-a'));
  s.appendEvent(requested('run-b', { principalId: 'p-b' }));
  assert.equal(s.listRuns({ principalId: 'p-a' }).length, 1);
  assert.equal(s.listRuns({ status: 'requested' }).length, 2);
});

test('RS17：空输入被拒绝', (t) => {
  const s = open(t, 'committee-rs17-');
  assert.throws(() => s.appendEvents([]), (e) => e.code === 'RUN_INVALID_INPUT');
});

test('RS18：批量事件原子性（中途失败整批回滚）', (t) => {
  const s = open(t, 'committee-rs18-');
  assert.throws(() => s.appendEvents([
    requested('run-1'),
    { runId: 'run-2', eventType: 'NotARealEvent', payload: {} },
  ]));
  assert.equal(s.getRun('run-1'), null, '整批失败后第一条也不应留下');
  assert.equal(s.readAllEvents().length, 0);
});

test('RS-ADM1：Append+Outbox 的 Admission 在同一事务内拒绝第二个活跃 Run', (t) => {
  const s = open(t, 'committee-rsadm-');
  s.appendEventsWithOutbox([requested('run-a')], {
    commandId: 'cmd-a', runId: 'run-a', adapterId: 'fake', payload: { runId: 'run-a' },
  }, { admission: { maxConcurrentRuns: 1 } });
  assert.throws(() => s.appendEventsWithOutbox([requested('run-b')], {
    commandId: 'cmd-b', runId: 'run-b', adapterId: 'fake', payload: { runId: 'run-b' },
  }, { admission: { maxConcurrentRuns: 1 } }), (e) => e.code === 'RUN_CONCURRENCY_LIMIT');
  assert.equal(s.getRun('run-b'), null);
});

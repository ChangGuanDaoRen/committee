// 原子批量事件追加测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, makeTempDir, removeDir } from './helpers.mjs';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import path from 'node:path';

function principalEvent(id, extra = {}) {
  return {
    eventType: 'PrincipalRegistered',
    payload: { principalId: id, displayName: `主体${id}`, kind: 'agent' },
    actorRef: 'test',
    ...extra,
  };
}

test('B1：批量事件版本连续且整批成功', (t) => {
  const { store } = makeOrg(t, 'committee-b1-');
  const result = store.appendEvents([
    principalEvent('p-1'),
    principalEvent('p-2'),
    principalEvent('p-3'),
  ]);

  assert.equal(result.events.length, 3);
  assert.deepEqual(result.events.map((e) => e.streamRevision), [1, 2, 3]);
  assert.deepEqual(result.duplicates, [false, false, false]);
  assert.equal(store.currentRevision(), 3);
});

test('B2：中间事件失败时整批回滚', (t) => {
  const { store } = makeOrg(t, 'committee-b2-');
  const before = store.readAllEvents().length;

  assert.throws(() => store.appendEvents([
    principalEvent('p-1'),
    { eventType: 'PrincipalRegistered', payload: { principalId: 'p-2' }, actorRef: 'test' }, // 缺 kind
    principalEvent('p-3'),
  ]), (e) => e.code === 'ORG_INVALID_PRINCIPAL_KIND' || e.code === 'ORG_INVALID_INPUT');

  assert.equal(store.readAllEvents().length, before, '一条都不能落库');
  assert.equal(store.currentRevision(), 0);
  assert.equal(store.readProjection().principals.length, 0);
});

test('B3：批内 eventId 重复被拒绝', (t) => {
  const { store } = makeOrg(t, 'committee-b3-');
  assert.throws(() => store.appendEvents([
    principalEvent('p-1', { eventId: 'same' }),
    principalEvent('p-2', { eventId: 'same' }),
  ]), (e) => e.code === 'ORG_INVALID_INPUT');
  assert.equal(store.readAllEvents().length, 0);
});

test('B4：批内幂等键重复被拒绝', (t) => {
  const { store } = makeOrg(t, 'committee-b4-');
  assert.throws(() => store.appendEvents([
    principalEvent('p-1', { idempotencyKey: 'k' }),
    principalEvent('p-2', { idempotencyKey: 'k' }),
  ]), (e) => e.code === 'ORG_INVALID_INPUT');
  assert.equal(store.readAllEvents().length, 0);
});

test('B5：整批重复提交幂等（同 eventId 同内容）', (t) => {
  const { store } = makeOrg(t, 'committee-b5-');
  const batch = [
    principalEvent('p-1', { eventId: 'e1' }),
    principalEvent('p-2', { eventId: 'e2' }),
  ];
  const first = store.appendEvents(batch);
  const second = store.appendEvents(batch);

  assert.deepEqual(first.duplicates, [false, false]);
  assert.deepEqual(second.duplicates, [true, true], '第二次全部是幂等命中');
  assert.equal(store.readAllEvents().length, 2);
});

test('B6：请求指纹冲突（同 eventId 不同内容）', (t) => {
  const { store } = makeOrg(t, 'committee-b6-');
  store.appendEvents([principalEvent('p-1', { eventId: 'e1' })]);
  assert.throws(
    () => store.appendEvents([principalEvent('p-1-changed', { eventId: 'e1' })]),
    (e) => e.code === 'ORG_EVENT_ID_CONFLICT',
  );
  assert.equal(store.readAllEvents().length, 1);
});

test('B7：expectedRevision 冲突', (t) => {
  const { store } = makeOrg(t, 'committee-b7-');
  store.appendEvents([principalEvent('p-1')]);
  assert.throws(
    () => store.appendEvents([principalEvent('p-2', { expectedRevision: 0 })]),
    (e) => e.code === 'ORG_REVISION_CONFLICT',
  );
  assert.equal(store.currentRevision(), 1);
});

test('B8：expectedRevision 正确时整批通过', (t) => {
  const { store } = makeOrg(t, 'committee-b8-');
  store.appendEvents([principalEvent('p-1')]);
  const result = store.appendEvents([
    principalEvent('p-2', { expectedRevision: 1 }),
    principalEvent('p-3'),
  ]);
  assert.deepEqual(result.events.map((e) => e.streamRevision), [2, 3]);
});

test('B9：appendEvent 与 appendEvents 语义一致', (t) => {
  const { store } = makeOrg(t, 'committee-b9-');
  const single = store.appendEvent(principalEvent('p-1'));
  const batch = store.appendEvents([principalEvent('p-2')]);

  assert.equal(single.duplicate, false);
  assert.equal(batch.duplicates[0], false);
  assert.equal(single.event.streamRevision, 1);
  assert.equal(batch.events[0].streamRevision, 2);
  // 单条重复
  const again = store.appendEvent(principalEvent('p-1', { eventId: single.event.eventId }));
  assert.equal(again.duplicate, true);
});

test('B10：并发批量写入不破坏版本顺序', async (t) => {
  const { store } = makeOrg(t, 'committee-b10-');
  const file = store.file;
  const { openCommittee, MODES } = await import('../../src/index.mjs');
  // 本用例验证的是**存储层** SQLite 并发仲裁（多连接写同库不破坏版本顺序），
  // 因此必须显式关闭 POC-10 的单实例锁——锁的作用正是禁止这种打开方式，
  // 锁本身的竞争行为由 tests/lock/ 单独验证。这不是放宽断言。
  const others = Array.from({ length: 3 }, () => openCommittee({
    file, busyTimeoutMs: 8000, mode: MODES.TEST_ONLY, instanceLock: false,
  }));
  t.after(() => others.forEach((o) => o.close()));

  const services = [store, ...others.map((o) => o.__internal.store)];
  // 每个连接写一批 2 条，共 4 批 8 条
  let ok = 0;
  const errors = [];
  for (const [i, s] of services.entries()) {
    try {
      s.appendEvents([
        principalEvent(`p-${i}-a`),
        principalEvent(`p-${i}-b`),
      ]);
      ok += 1;
    } catch (e) { errors.push(e.code); }
  }

  assert.equal(ok, services.length, `全部批次应成功，实际 ${ok}，错误 ${errors.join(',')}`);
  const events = store.readAllEvents();
  assert.equal(events.length, services.length * 2);
  assert.deepEqual(
    events.map((e) => e.streamRevision),
    Array.from({ length: services.length * 2 }, (_, i) => i + 1),
    '版本必须连续无空洞',
  );
  assert.equal(new Set(events.map((e) => e.eventId)).size, events.length);
  assert.equal(store.checkIntegrity().ok, true);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('B11：批量事件在事务中应用投影，失败不留投影副作用', (t) => {
  const { store } = makeOrg(t, 'committee-b11-');
  assert.throws(() => store.appendEvents([
    principalEvent('p-1'),
    principalEvent('p-2'),
    { eventType: 'CommitteeCreated', payload: {}, actorRef: 'test' },
  ]), (e) => e.code === 'ORG_INVALID_INPUT');

  const projection = store.readProjection();
  assert.equal(projection.principals.length, 0, '失败批次的投影必须回滚');
  assert.equal(projection.committees.length, 0);
});

test('B12：批量写入后备份可恢复完整批次', async (t) => {
  const dir = makeTempDir('committee-b12-');
  const file = path.join(dir, 'org.db');
  const store = openOrgStore({ file });
  t.after(() => { store.close(); removeDir(dir); });

  store.appendEvents([principalEvent('p-1'), principalEvent('p-2'), principalEvent('p-3')]);
  const backupFile = path.join(dir, 'backup', 'b.db');
  await store.backupTo(backupFile);

  const restored = openOrgStore({ file: backupFile });
  t.after(() => restored.close());
  assert.equal(restored.readAllEvents().length, 3);
  assert.equal(restored.currentRevision(), 3);
  assert.deepEqual(restored.readEvents().map((e) => e.streamRevision), [1, 2, 3]);
});

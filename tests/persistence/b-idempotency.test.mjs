// 测试 B：幂等 —— 重复 eventId / 幂等键不产生重复事实；内容不同必须冲突。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath } from './helpers.mjs';

const principal = {
  streamId: 'org',
  eventType: 'PrincipalRegistered',
  payload: { principalId: 'p-1', displayName: '合成主体一', kind: 'agent' },
  actorRef: 'test:bootstrap',
};

test('B1：同 eventId 同内容重复提交 → 幂等成功，不新增事件', async (t) => {
  const dir = makeTempDir('committee-b1-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  const first = store.appendEvent({ ...principal, eventId: 'evt-fixed-1' });
  const second = store.appendEvent({ ...principal, eventId: 'evt-fixed-1' });

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.event.eventId, 'evt-fixed-1');
  assert.equal(store.readEvents('org').length, 1);
  assert.equal(store.currentRevision('org'), 1);
  assert.equal(store.readProjection().principals.length, 1);
});

test('B2：同 eventId 不同内容 → 冲突，不覆盖原事件', async (t) => {
  const dir = makeTempDir('committee-b2-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  store.appendEvent({ ...principal, eventId: 'evt-fixed-2' });

  assert.throws(
    () => store.appendEvent({
      ...principal,
      eventId: 'evt-fixed-2',
      payload: { principalId: 'p-1', displayName: '被篡改的名字', kind: 'agent' },
    }),
    (error) => error.code === 'ORG_EVENT_ID_CONFLICT',
  );

  const events = store.readEvents('org');
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.displayName, '合成主体一', '原事件内容不得被覆盖');
});

test('B3：同幂等键同内容重复提交 → 幂等成功', async (t) => {
  const dir = makeTempDir('committee-b3-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  const first = store.appendEvent({ ...principal, idempotencyKey: 'idem-1' });
  const second = store.appendEvent({ ...principal, idempotencyKey: 'idem-1' });

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.event.eventId, first.event.eventId, '应返回同一条事件');
  assert.equal(store.readEvents('org').length, 1);
});

test('B4：同幂等键不同内容 → 冲突，不静默接受', async (t) => {
  const dir = makeTempDir('committee-b4-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  store.appendEvent({ ...principal, idempotencyKey: 'idem-2' });

  assert.throws(
    () => store.appendEvent({
      ...principal,
      idempotencyKey: 'idem-2',
      payload: { principalId: 'p-2', displayName: '另一个主体', kind: 'agent' },
    }),
    (error) => error.code === 'ORG_IDEMPOTENCY_CONFLICT',
  );

  assert.equal(store.readEvents('org').length, 1);
  assert.equal(store.readProjection().principals.length, 1);
  assert.equal(store.readProjection().principals[0].principal_id, 'p-1');
});

test('B5：payload 键顺序不同但语义相同 → 视为同一内容（canonical 哈希）', async (t) => {
  const dir = makeTempDir('committee-b5-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  store.appendEvent({
    ...principal,
    eventId: 'evt-order',
    payload: { principalId: 'p-1', displayName: '合成主体一', kind: 'agent' },
  });
  const second = store.appendEvent({
    ...principal,
    eventId: 'evt-order',
    payload: { kind: 'agent', principalId: 'p-1', displayName: '合成主体一' },
  });

  assert.equal(second.duplicate, true);
  assert.equal(store.readEvents('org').length, 1);
});

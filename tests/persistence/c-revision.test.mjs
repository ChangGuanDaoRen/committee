// 测试 C：版本冲突 —— 过期 expectedRevision 必须被拒绝。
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

test('C1：正确 expectedRevision 可以写入', async (t) => {
  const dir = makeTempDir('committee-c1-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  const first = store.appendEvent({ ...principal, expectedRevision: 0 });
  assert.equal(first.event.streamRevision, 1);

  const second = store.appendEvent({
    ...principal,
    eventType: 'CommitteeCreated',
    payload: { committeeId: 'c-1', name: '合成委员会', parentId: null },
    expectedRevision: 1,
  });
  assert.equal(second.event.streamRevision, 2);
});

test('C2：过期 expectedRevision 被拒绝，且不写入任何东西', async (t) => {
  const dir = makeTempDir('committee-c2-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  store.appendEvent({ ...principal, expectedRevision: 0 });

  // 模拟两个并发写者都以为自己是版本 0 之后
  assert.throws(
    () => store.appendEvent({
      ...principal,
      eventType: 'CommitteeCreated',
      payload: { committeeId: 'c-1', name: '合成委员会', parentId: null },
      expectedRevision: 0,
    }),
    (error) => {
      assert.equal(error.code, 'ORG_REVISION_CONFLICT');
      assert.equal(error.expectedRevision, 0);
      assert.equal(error.currentRevision, 1);
      return true;
    },
  );

  assert.equal(store.readEvents('org').length, 1);
  assert.equal(store.currentRevision('org'), 1);
  assert.equal(store.readProjection().committees.length, 0, '冲突时不得产生投影副作用');
});

test('C3：不传 expectedRevision 时不校验版本（显式 opt-out）', async (t) => {
  const dir = makeTempDir('committee-c3-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  store.appendEvent({ ...principal });
  const second = store.appendEvent({
    ...principal,
    eventType: 'CommitteeCreated',
    payload: { committeeId: 'c-1', name: '合成委员会', parentId: null },
  });
  assert.equal(second.event.streamRevision, 2);
});

test('C4：流版本与事件表始终一致', async (t) => {
  const dir = makeTempDir('committee-c4-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (let i = 0; i < 5; i += 1) {
    store.appendEvent({
      ...principal,
      payload: { principalId: `p-${i}`, displayName: `主体${i}`, kind: 'agent' },
    });
  }
  const events = store.readEvents('org');
  const maxRevision = Math.max(...events.map((e) => e.streamRevision));
  assert.equal(store.currentRevision('org'), maxRevision);
  assert.equal(events.length, 5);
  // 版本连续、无空洞
  assert.deepEqual(events.map((e) => e.streamRevision), [1, 2, 3, 4, 5]);
});

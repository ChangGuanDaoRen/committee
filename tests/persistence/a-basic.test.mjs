// 测试 A：基本写入 —— 建库、追加事件、读取事件、Projection 更新。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EVENT_SCHEMA_VERSION } from '../../src/persistence/schema.mjs';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath, sampleEvents } from './helpers.mjs';

test('A：基本写入与投影更新', async (t) => {
  const dir = makeTempDir('committee-a-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  const events = sampleEvents();
  const results = events.map((e) => store.appendEvent(e));

  assert.equal(results.every((r) => r.duplicate === false), true, '首次写入都不应是重复');

  // 事件读取：顺序、版本、内容
  const stored = store.readEvents('org');
  assert.equal(stored.length, 3);
  assert.deepEqual(stored.map((e) => e.streamRevision), [1, 2, 3]);
  assert.deepEqual(stored.map((e) => e.eventType), [
    'PrincipalRegistered', 'CommitteeCreated', 'MembershipGranted',
  ]);
  assert.equal(stored[0].payload.principalId, 'p-1');
  // 版本号随阶段升级（POC-05 起为 4），这里只断言「等于当前常量」
  assert.equal(stored[0].schemaVersion, EVENT_SCHEMA_VERSION);
  assert.equal(store.currentRevision('org'), 3);

  // 投影：五类实体，本用例只产生前三条
  const projection = store.readProjection();
  assert.equal(projection.principals.length, 1);
  assert.equal(projection.committees.length, 1);
  assert.equal(projection.memberships.length, 1);
  assert.equal(projection.roleDefinitions.length, 0);
  assert.equal(projection.roleAssignments.length, 0);
  assert.equal(projection.principals[0].principal_id, 'p-1');
  assert.equal(projection.principals[0].display_name, '合成主体一');
  assert.equal(projection.committees[0].committee_id, 'c-1');
  // POC-02 起 membership 不再承载 role，职务由 RoleAssignment 表达
  assert.equal(Object.hasOwn(projection.memberships[0], 'role'), false);
  assert.equal(projection.memberships[0].status, 'active');

  // 事件文件确实落盘
  assert.ok(path.basename(store.file) === 'org.db');

  // 投影与事件重放一致
  const consistency = store.verifyProjectionConsistency();
  assert.equal(consistency.ok, true);

  // 完整性
  const integrity = store.checkIntegrity();
  assert.equal(integrity.ok, true);
});

test('A2：未知事件类型被拒绝，且不落库', async (t) => {
  const dir = makeTempDir('committee-a2-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  assert.throws(
    () => store.appendEvent({ streamId: 'org', eventType: 'NotAnEvent', payload: {} }),
    (error) => error.code === 'ORG_UNKNOWN_EVENT_TYPE',
  );
  assert.equal(store.readEvents('org').length, 0);
  assert.equal(store.currentRevision('org'), 0);
});

test('A3：payload 缺失必填字段时整笔回滚', async (t) => {
  const dir = makeTempDir('committee-a3-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  assert.throws(
    () => store.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: {} }),
    (error) => error.code === 'ORG_INVALID_INPUT',
  );
  // 事件与流版本都必须回滚
  assert.equal(store.readEvents('org').length, 0);
  assert.equal(store.currentRevision('org'), 0);
  assert.equal(store.readProjection().principals.length, 0);
});

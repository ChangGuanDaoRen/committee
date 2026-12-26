// 测试 D：Projection 重建 —— 删掉投影后仅从事件重算，结果与原状态一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath, sampleEvents } from './helpers.mjs';
import { openStoreWithRawAccess, rawExec } from './raw-access.mjs';

test('D1：清空投影后重建，结果与重建前一致', async (t) => {
  const dir = makeTempDir('committee-d1-');
  const store = openStoreWithRawAccess({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);
  const before = store.readProjection();

  // 直接清空投影表，模拟投影丢失或损坏（需要测试专用原始连接）
  rawExec(store, 'DELETE FROM org_projection_membership');
  rawExec(store, 'DELETE FROM org_projection_committee');
  rawExec(store, 'DELETE FROM org_projection_principal');
  rawExec(store, 'DELETE FROM org_projection_state');
  assert.equal(store.readProjection().principals.length, 0, '清空后应为空');

  const result = store.rebuildProjection();
  assert.equal(result.applied, 3);

  const after = store.readProjection();
  assert.deepEqual(after, before, '重建结果必须与重建前完全一致');
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('D2：重建是幂等的，连做两次结果相同', async (t) => {
  const dir = makeTempDir('committee-d2-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);
  const first = store.rebuildProjection();
  const snapshot1 = store.readProjection();
  const second = store.rebuildProjection();
  const snapshot2 = store.readProjection();

  assert.equal(first.applied, 3);
  assert.equal(second.applied, 3);
  assert.deepEqual(snapshot2, snapshot1);
});

test('D3：投影被手工改坏后，一致性自检能发现', async (t) => {
  const dir = makeTempDir('committee-d3-');
  const store = openStoreWithRawAccess({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);
  assert.equal(store.verifyProjectionConsistency().ok, true);

  // 篡改投影（模拟外部误写）
  rawExec(store, 'UPDATE org_projection_principal SET display_name = ? WHERE principal_id = ?', '被改坏', 'p-1');

  const check = store.verifyProjectionConsistency();
  assert.equal(check.ok, false, '自检必须发现投影与事件不一致');
  assert.equal(check.actual.principals[0].display_name, '被改坏');
  assert.equal(check.expected.principals[0].display_name, '合成主体一');

  // 重建后恢复一致
  store.rebuildProjection();
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('D4：空库重建得到空投影，不报错', async (t) => {
  const dir = makeTempDir('committee-d4-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  const result = store.rebuildProjection();
  assert.equal(result.applied, 0);
  const projection = store.readProjection();
  assert.deepEqual(projection, {
    principals: [], committees: [], memberships: [], roleDefinitions: [], roleAssignments: [],
    mandates: [], delegations: [],
    meetings: [], attendances: [], proposals: [], votes: [], ballots: [], decisions: [], minutes: [],
    // POC-13
    agendas: [], agendaItems: [], resolutions: [],
  });
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('D5：重建不受投影中残留脏数据影响（先删后建）', async (t) => {
  const dir = makeTempDir('committee-d5-');
  const store = openStoreWithRawAccess({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);
  // 插入一条事件里不存在的脏投影
  rawExec(
    store,
    'INSERT INTO org_projection_principal (principal_id, display_name, kind, created_at) VALUES (?, ?, ?, ?)',
    'ghost', '幽灵主体', 'agent', new Date().toISOString(),
  );
  assert.equal(store.readProjection().principals.length, 2);

  store.rebuildProjection();
  const projection = store.readProjection();
  assert.equal(projection.principals.length, 1, '脏投影必须被清除');
  assert.equal(projection.principals[0].principal_id, 'p-1');
});

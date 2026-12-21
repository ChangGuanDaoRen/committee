// 测试 H：只追加边界（POC-01.1 / 3.1）。
//
// 要证明两件事，并且如实写明边界：
// 1. 正常 OrgStore API 拿不到原始连接，无法改历史。
// 2. 即使有人拿到连接，数据库触发器也阻断 UPDATE / DELETE。
// 3. 但「拥有数据库文件写权限的人直接改字节」不在防护范围内——这条也测出来，作为已知边界记录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openOrgStore, inspectOrgStore } from '../../src/persistence/org-store.mjs';
import { openDatabase } from '../../src/persistence/database-adapter.mjs';
import { makeTempDir, removeDir, dbPath, sampleEvents } from './helpers.mjs';
import { openStoreWithRawAccess, rawExec, rawQuery, forceMutateEvent } from './raw-access.mjs';

test('H1：正常 store 不暴露原始数据库连接', async (t) => {
  const dir = makeTempDir('committee-h1-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  assert.equal(store.db, undefined, 'store.db 不应存在');
  assert.equal(store.__rawDatabaseForTests, undefined, '正常路径不应拿到原始连接');

  // 也不应存在其它能直接执行 SQL 的入口
  const dangerous = ['exec', 'run', 'get', 'all', 'prepare', 'transaction'];
  for (const key of dangerous) {
    assert.equal(typeof store[key], 'undefined', `store.${key} 不应暴露`);
  }

  // 受控方法仍然可用
  for (const method of ['appendEvent', 'readEvents', 'readAllEvents', 'currentRevision',
    'readProjection', 'rebuildProjection', 'checkIntegrity', 'verifyProjectionConsistency', 'backupTo']) {
    assert.equal(typeof store[method], 'function', `store.${method} 应该可用`);
  }
});

test('H2：数据库触发器阻断对 org_event 的 UPDATE', async (t) => {
  const dir = makeTempDir('committee-h2-');
  const store = openStoreWithRawAccess({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);

  assert.throws(
    () => rawExec(store, "UPDATE org_event SET payload_json = '{}' WHERE stream_id = 'org'"),
    (error) => {
      assert.match(String(error.sqliteMessage ?? error.message), /APPEND_ONLY/);
      return true;
    },
  );

  // 事件内容没变
  const events = store.readEvents('org');
  assert.equal(events.length, 3);
  assert.equal(events[0].payload.principalId, 'p-1');
});

test('H3：数据库触发器阻断对 org_event 的 DELETE', async (t) => {
  const dir = makeTempDir('committee-h3-');
  const store = openStoreWithRawAccess({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);

  assert.throws(
    () => rawExec(store, "DELETE FROM org_event WHERE stream_id = 'org'"),
    (error) => {
      assert.match(String(error.sqliteMessage ?? error.message), /APPEND_ONLY/);
      return true;
    },
  );
  assert.equal(store.readEvents('org').length, 3, '历史不得被删除');

  // 单条删除同样被挡
  assert.throws(
    () => rawExec(store, 'DELETE FROM org_event WHERE event_id = ?', store.readEvents('org')[0].eventId),
    /APPEND_ONLY/,
  );
  assert.equal(store.readEvents('org').length, 3);
});

test('H4：绕过触发器改历史后，一致性自检能发现（已知边界，非防护目标）', async (t) => {
  const dir = makeTempDir('committee-h4-');
  const store = openStoreWithRawAccess({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);
  assert.equal(store.verifyProjectionConsistency().ok, true);

  // forceMutateEvent 会临时摘掉触发器：证明「有文件控制权的人能改」
  forceMutateEvent(store, "UPDATE org_event SET payload_json = ? WHERE event_id = ?",
    JSON.stringify({ principalId: 'p-1', displayName: '被改过', kind: 'agent' }),
    store.readEvents('org')[0].eventId);

  // 投影仍是原值，于是投影与事件重放不一致 —— 说明篡改可被发现
  const consistency = store.verifyProjectionConsistency();
  assert.equal(consistency.ok, false, '篡改历史后，投影与事件重放必须不一致');

  // 重建后投影跟随被篡改的事件：这正说明「事件是事实源，但事实源本身被改了就无从恢复」
  store.rebuildProjection();
  assert.equal(store.readProjection().principals[0].display_name, '被改过');
});

test('H5：触发器在重开数据库后依然存在', async (t) => {
  const dir = makeTempDir('committee-h5-');
  const file = dbPath(dir);
  const first = openStoreWithRawAccess({ file });
  for (const event of sampleEvents()) first.appendEvent(event);
  first.close();

  const second = openStoreWithRawAccess({ file });
  t.after(() => { second.close(); removeDir(dir); });

  const triggers = rawQuery(second, "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='org_event'");
  const names = triggers.map((r) => r.name).sort();
  assert.deepEqual(names, ['trg_org_event_no_delete', 'trg_org_event_no_update']);

  assert.throws(() => rawExec(second, 'DELETE FROM org_event'), /APPEND_ONLY/);
});

test('H6：只读连接不能写，也不能被触发器误伤', async (t) => {
  const dir = makeTempDir('committee-h6-');
  const file = dbPath(dir);
  const store = openOrgStore({ file });
  for (const event of sampleEvents()) store.appendEvent(event);
  store.close();

  const ro = openDatabase(file, { readOnly: true });
  t.after(() => removeDir(dir));
  try {
    assert.equal(ro.get('SELECT count(*) AS c FROM org_event').c, 3);
    assert.throws(() => ro.run("UPDATE org_event SET actor_ref = 'x'"), (error) => {
      assert.equal(error.code, 'DB_ERROR');
      assert.match(String(error.sqliteMessage), /readonly/i);
      return true;
    });
  } finally {
    ro.close();
  }

  // 只读检查仍然可用
  const info = inspectOrgStore(file);
  assert.equal(info.eventCount, 3);
  assert.equal(info.integrity.ok, true);
});

test('H7：投影表可以改（它本来就是派生视图），但事件不能', async (t) => {
  const dir = makeTempDir('committee-h7-');
  const store = openStoreWithRawAccess({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);

  // 投影可写：这是设计允许的，因为投影可重建
  rawExec(store, "UPDATE org_projection_principal SET display_name = '临时改' WHERE principal_id = 'p-1'");
  assert.equal(store.readProjection().principals[0].display_name, '临时改');

  // 事件不可写
  assert.throws(() => rawExec(store, "UPDATE org_event SET actor_ref = 'x'"), /APPEND_ONLY/);

  // 重建后投影恢复
  store.rebuildProjection();
  assert.equal(store.readProjection().principals[0].display_name, '合成主体一');
});

// 测试 K：单流契约、数据库版本、异步事务（POC-01.1 / 3.4、3.6、3.7）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openOrgStore, inspectOrgStore } from '../../src/persistence/org-store.mjs';
import { openDatabase } from '../../src/persistence/database-adapter.mjs';
import { DB_SCHEMA_VERSION, EVENT_SCHEMA_VERSION, STREAM_ID } from '../../src/persistence/schema.mjs';
import { makeTempDir, removeDir, dbPath, sampleEvents, makeTempDirFor } from './helpers.mjs';

// ---------------------------------------------------------------------------
// 3.4 单流契约
// ---------------------------------------------------------------------------

test('K1：只接受单一流 org，其它 streamId 被拒绝', (t) => {
  const dir = makeTempDir('committee-k1-');
  const s = openOrgStore({ file: dbPath(dir) });
  t.after(() => { s.close(); removeDir(dir); });

  assert.equal(STREAM_ID, 'org');
  assert.equal(s.streamId, 'org');

  // undefined 表示「用默认流」，这是有意的便利行为，与读接口默认值一致
  const withDefault = s.appendEvent({ streamId: undefined, eventType: 'PrincipalRegistered', payload: { principalId: 'p-default', displayName: '默认流主体', kind: 'agent' } });
  assert.equal(withDefault.event.streamId, 'org');

  // 其余值必须拒绝
  for (const bad of ['other', 'committee:c-1', 'ORG', '', null]) {
    assert.throws(
      () => s.appendEvent({ streamId: bad, eventType: 'PrincipalRegistered', payload: { principalId: 'p', displayName: '主体', kind: 'agent' } }),
      (e) => e.code === 'ORG_UNKNOWN_STREAM' || e.code === 'ORG_INVALID_INPUT',
      `streamId=${String(bad)} 应被拒绝`,
    );
  }
  assert.equal(s.readAllEvents().length, 1, '只有默认流那一条落了库');
});

test('K2：读取接口同样受单流约束', (t) => {
  const dir = makeTempDir('committee-k2-');
  const s = openOrgStore({ file: dbPath(dir) });
  t.after(() => { s.close(); removeDir(dir); });

  s.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' } });
  assert.equal(s.readEvents().length, 1, '默认参数即可读');
  assert.equal(s.readEvents('org').length, 1);
  assert.throws(() => s.readEvents('other'), (e) => e.code === 'ORG_UNKNOWN_STREAM');
  assert.throws(() => s.currentRevision('other'), (e) => e.code === 'ORG_UNKNOWN_STREAM');
});

test('K3：库里只有 org 一个流', (t) => {
  const dir = makeTempDir('committee-k3-');
  const s = openOrgStore({ file: dbPath(dir) });
  t.after(() => { s.close(); removeDir(dir); });

  for (const event of sampleEvents()) s.appendEvent(event);
  const streams = new Set(s.readAllEvents().map((e) => e.streamId));
  assert.deepEqual([...streams], ['org']);
});

// ---------------------------------------------------------------------------
// 3.6 数据库版本与事件版本分离
// ---------------------------------------------------------------------------

test('K4：新库写入 DB_SCHEMA_VERSION，与事件版本独立', (t) => {
  const dir = makeTempDirFor(t, 'committee-k4-');
  const file = dbPath(dir);
  const s = openOrgStore({ file });
  s.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' } });
  s.close();

  assert.notEqual(DB_SCHEMA_VERSION, undefined);
  assert.notEqual(EVENT_SCHEMA_VERSION, undefined);

  const raw = openDatabase(file, { readOnly: true });
  try {
    assert.equal(raw.getUserVersion(), DB_SCHEMA_VERSION, 'user_version 应等于 DB_SCHEMA_VERSION');
    const row = raw.get('SELECT schema_version FROM org_event LIMIT 1');
    assert.equal(row.schema_version, EVENT_SCHEMA_VERSION, '事件行存的是 EVENT_SCHEMA_VERSION');
  } finally {
    raw.close();
  }

  const info = inspectOrgStore(file);
  assert.equal(info.dbSchemaVersion, DB_SCHEMA_VERSION);
});

test('K5：user_version 高于程序支持时拒绝打开', (t) => {
  const dir = makeTempDirFor(t, 'committee-k5-');
  const file = dbPath(dir);
  const s = openOrgStore({ file });
  s.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' } });
  s.close();

  const raw = openDatabase(file);
  raw.setUserVersion(DB_SCHEMA_VERSION + 5);
  raw.close();

  assert.throws(
    () => openOrgStore({ file }),
    (e) => e.code === 'ORG_DB_SCHEMA_TOO_NEW',
  );
});

test('K6：POC-01 老库（user_version=0）能自动迁移到当前版本', (t) => {
  const dir = makeTempDirFor(t, 'committee-k6-');
  const file = dbPath(dir);

  // 手工造一个 POC-01 结构的库：有表、无 request_hash、user_version=0
  const legacy = openDatabase(file);
  legacy.exec(`
    CREATE TABLE org_event (
      event_id TEXT NOT NULL PRIMARY KEY,
      stream_id TEXT NOT NULL,
      stream_revision INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      actor_ref TEXT NOT NULL,
      idempotency_key TEXT,
      payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      UNIQUE (stream_id, stream_revision)
    );
    CREATE TABLE org_stream (stream_id TEXT NOT NULL PRIMARY KEY, current_revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE org_projection_principal (principal_id TEXT NOT NULL PRIMARY KEY, display_name TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE org_projection_committee (committee_id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, created_at TEXT NOT NULL);
    CREATE TABLE org_projection_membership (membership_id TEXT NOT NULL PRIMARY KEY, principal_id TEXT NOT NULL, committee_id TEXT NOT NULL, role TEXT NOT NULL, granted_at TEXT NOT NULL, revoked_at TEXT, UNIQUE (principal_id, committee_id, role));
    CREATE TABLE org_projection_state (projection_name TEXT NOT NULL PRIMARY KEY, last_event_id TEXT, last_recorded_at TEXT, rebuilt_at TEXT);
  `);
  legacy.run(
    `INSERT INTO org_event (event_id, stream_id, stream_revision, event_type, schema_version,
       occurred_at, recorded_at, actor_ref, idempotency_key, payload_json, payload_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    'legacy-1', 'org', 1, 'PrincipalRegistered', 1,
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'actor:A', null,
    JSON.stringify({ principalId: 'p-old', displayName: '旧主体', kind: 'agent' }), 'oldhash',
  );
  legacy.run('INSERT INTO org_stream (stream_id, current_revision, updated_at) VALUES (?,?,?)', 'org', 1, '2026-01-01T00:00:00.000Z');
  legacy.run('INSERT INTO org_projection_principal (principal_id, display_name, kind, created_at) VALUES (?,?,?,?)', 'p-old', '旧主体', 'agent', '2026-01-01T00:00:00.000Z');
  legacy.close();

  // 打开即迁移
  const s = openOrgStore({ file });
  t.after(() => { s.close(); removeDir(dir); });

  assert.equal(s.dbSchemaVersion, DB_SCHEMA_VERSION);
  assert.equal(s.currentRevision(), 1, '老事件保留');
  assert.equal(s.readEvents()[0].eventId, 'legacy-1');
  assert.equal(s.readProjection().principals.length, 1);

  // 迁移后的库可继续写入
  s.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-new', displayName: '新主体', kind: 'agent' } });
  assert.equal(s.readEvents().length, 2);
  assert.equal(s.verifyProjectionConsistency().ok, true);

  // 老行的 request_hash 是 legacy 前缀，不会被误判成新请求的幂等命中
  const raw = openDatabase(file, { readOnly: true });
  try {
    assert.match(raw.get("SELECT request_hash FROM org_event WHERE event_id='legacy-1'").request_hash, /^legacy:/);
  } finally { raw.close(); }
});

test('K7：迁移是幂等的，反复打开不重复执行', (t) => {
  const dir = makeTempDir('committee-k7-');
  const file = dbPath(dir);
  let s = openOrgStore({ file });
  s.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' } });
  s.close();

  for (let i = 0; i < 3; i += 1) {
    s = openOrgStore({ file });
    assert.equal(s.dbSchemaVersion, DB_SCHEMA_VERSION);
    assert.equal(s.readEvents().length, 1);
    s.close();
  }
  removeDir(dir);
});

// ---------------------------------------------------------------------------
// 3.7 异步事务回调
// ---------------------------------------------------------------------------

test('K8：async 回调被明确拒绝，且不产生部分提交', (t) => {
  const dir = makeTempDir('committee-k8-');
  const file = dbPath(dir);
  const db = openDatabase(file);
  t.after(() => { db.close(); removeDir(dir); });
  db.exec('CREATE TABLE t(v TEXT)');

  assert.throws(
    () => db.transaction(async () => {
      db.run('INSERT INTO t VALUES(?)', 'first');
    }),
    (e) => e.code === 'DB_ASYNC_TRANSACTION_UNSUPPORTED',
  );
  assert.equal(db.get('SELECT count(*) AS c FROM t').c, 0, '不得留下部分提交');
});

test('K9：非 async 函数但返回 Promise 也被拒绝并回滚', (t) => {
  const dir = makeTempDir('committee-k9-');
  const file = dbPath(dir);
  const db = openDatabase(file);
  t.after(() => { db.close(); removeDir(dir); });
  db.exec('CREATE TABLE t(v TEXT)');

  assert.throws(
    () => db.transaction(() => {
      db.run('INSERT INTO t VALUES(?)', 'first');
      return Promise.resolve('x');
    }),
    (e) => e.code === 'DB_ASYNC_TRANSACTION_UNSUPPORTED',
  );
  assert.equal(db.get('SELECT count(*) AS c FROM t').c, 0, '返回 Promise 时必须回滚');
});

test('K10：同步回调正常提交', (t) => {
  const dir = makeTempDir('committee-k10-');
  const db = openDatabase(dbPath(dir));
  t.after(() => { db.close(); removeDir(dir); });
  db.exec('CREATE TABLE t(v TEXT)');

  const result = db.transaction(() => {
    db.run('INSERT INTO t VALUES(?)', 'a');
    db.run('INSERT INTO t VALUES(?)', 'b');
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(db.get('SELECT count(*) AS c FROM t').c, 2);
});

test('K11：同步回调抛错时整体回滚', (t) => {
  const dir = makeTempDir('committee-k11-');
  const db = openDatabase(dbPath(dir));
  t.after(() => { db.close(); removeDir(dir); });
  db.exec('CREATE TABLE t(v TEXT)');

  assert.throws(() => db.transaction(() => {
    db.run('INSERT INTO t VALUES(?)', 'a');
    throw new Error('boom');
  }), /boom/);
  assert.equal(db.get('SELECT count(*) AS c FROM t').c, 0);
});

test('K12：Org Store 的写入路径不受异步事务影响（内部全同步）', (t) => {
  const dir = makeTempDir('committee-k12-');
  const s = openOrgStore({ file: dbPath(dir) });
  t.after(() => { s.close(); removeDir(dir); });

  const result = s.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' },
  });
  assert.equal(result instanceof Promise, false, 'appendEvent 必须是同步返回');
  assert.equal(result.duplicate, false);
  assert.equal(s.readEvents().length, 1);
});

test('K13：备份文件也带正确版本标记', async (t) => {
  const dir = makeTempDir('committee-k13-');
  const s = openOrgStore({ file: dbPath(dir) });
  t.after(() => { s.close(); removeDir(dir); });
  s.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' } });

  const target = path.join(dir, 'backup', 'b.db');
  await s.backupTo(target);
  assert.ok(fs.existsSync(target));
  const info = inspectOrgStore(target);
  assert.equal(info.dbSchemaVersion, DB_SCHEMA_VERSION);
  assert.equal(info.eventCount, 1);
});

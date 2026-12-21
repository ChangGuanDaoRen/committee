// 数据库迁移与历史事件兼容测试。
//
// 必须人工构造旧版数据库，不能只测全新库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeDir, makeOrg } from './helpers.mjs';
import { openDatabase } from '../../src/persistence/database-adapter.mjs';
import { openOrgStore, inspectOrgStore } from '../../src/persistence/org-store.mjs';
import { createOrganizationService } from '../../src/domain/organization-service.mjs';
import { DB_SCHEMA_VERSION, EVENT_SCHEMA_VERSION } from '../../src/persistence/schema.mjs';

/** 造一个 POC-01 原始库：有表、无 request_hash、user_version=0、membership 带 role。 */
function createPoc01Database(file) {
  const db = openDatabase(file);
  db.exec(`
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
    CREATE TABLE org_projection_membership (
      membership_id TEXT NOT NULL PRIMARY KEY,
      principal_id TEXT NOT NULL,
      committee_id TEXT NOT NULL,
      role TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      revoked_at TEXT,
      UNIQUE (principal_id, committee_id, role)
    );
    CREATE TABLE org_projection_state (projection_name TEXT NOT NULL PRIMARY KEY, last_event_id TEXT, last_recorded_at TEXT, rebuilt_at TEXT);
  `);
  return db;
}

function insertLegacyEvent(db, { eventId, rev, eventType, payload, actorRef = 'legacy:actor' }) {
  const payloadJson = JSON.stringify(payload);
  db.run(
    `INSERT INTO org_event (event_id, stream_id, stream_revision, event_type, schema_version,
       occurred_at, recorded_at, actor_ref, idempotency_key, payload_json, payload_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    eventId, 'org', rev, eventType, 1,
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', actorRef, null,
    payloadJson, `legacyhash-${eventId}`,
  );
}

test('G1：POC-01 原始库（user_version=0）迁移到 v3 并保留数据', (t) => {
  const dir = makeTempDir('committee-g1-');
  const file = path.join(dir, 'legacy.db');
  t.after(() => removeDir(dir));

  const db = createPoc01Database(file);
  insertLegacyEvent(db, { eventId: 'e1', rev: 1, eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '旧主体', kind: 'agent' } });
  insertLegacyEvent(db, { eventId: 'e2', rev: 2, eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '旧委员会', parentId: null } });
  insertLegacyEvent(db, { eventId: 'e3', rev: 3, eventType: 'MembershipGranted', payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1', role: 'member' } });
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 3, '2026-01-01T00:00:00.000Z');
  db.run('INSERT INTO org_projection_principal VALUES (?,?,?,?)', 'p-1', '旧主体', 'agent', '2026-01-01T00:00:00.000Z');
  db.run('INSERT INTO org_projection_committee VALUES (?,?,?,?)', 'c-1', '旧委员会', null, '2026-01-01T00:00:00.000Z');
  db.run('INSERT INTO org_projection_membership VALUES (?,?,?,?,?,?)', 'm-1', 'p-1', 'c-1', 'member', '2026-01-01T00:00:00.000Z', null);
  db.close();

  const store = openOrgStore({ file });
  t.after(() => store.close());

  assert.equal(store.dbSchemaVersion, DB_SCHEMA_VERSION);
  assert.equal(store.currentRevision(), 3, '历史事件保留');
  assert.equal(store.readAllEvents().length, 3);

  const projection = store.readProjection();
  assert.equal(projection.principals.length, 1);
  assert.equal(projection.committees.length, 1);
  assert.equal(projection.memberships.length, 1);
  assert.equal(projection.memberships[0].status, 'active');
  assert.equal(Object.hasOwn(projection.memberships[0], 'role'), false, 'role 列必须已移除');
});

test('G2：旧 MembershipGranted 带 role 时，重建投影确定性生成职务', (t) => {
  const dir = makeTempDir('committee-g2-');
  const file = path.join(dir, 'legacy.db');
  t.after(() => removeDir(dir));

  const db = createPoc01Database(file);
  insertLegacyEvent(db, { eventId: 'e1', rev: 1, eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '旧主体', kind: 'agent' } });
  insertLegacyEvent(db, { eventId: 'e2', rev: 2, eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '旧委员会', parentId: null } });
  insertLegacyEvent(db, {
    eventId: 'e3', rev: 3, eventType: 'MembershipGranted',
    payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1', role: 'member' },
    actorRef: 'legacy:boss',
  });
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 3, '2026-01-01T00:00:00.000Z');
  db.close();

  const store = openOrgStore({ file });
  t.after(() => store.close());
  const org = createOrganizationService(store);

  store.rebuildProjection();
  const defs = org.listRoleDefinitions('c-1');
  const assignments = org.listRoleAssignments('m-1');

  assert.equal(defs.length, 1, '应为历史 role 生成一个职务定义');
  assert.equal(defs[0].name, 'member');
  assert.equal(assignments.length, 1, '应为历史 role 生成一个任命');
  assert.equal(assignments[0].assigned_by, 'legacy:boss', 'assignedBy 用原始 actorRef');
  assert.equal(assignments[0].status, 'active');

  // 重建两次结果必须一致（稳定 ID）
  const snapshot1 = { defs: org.listRoleDefinitions('c-1'), assignments: org.listRoleAssignments('m-1') };
  store.rebuildProjection();
  const snapshot2 = { defs: org.listRoleDefinitions('c-1'), assignments: org.listRoleAssignments('m-1') };
  assert.deepEqual(snapshot2, snapshot1, '重复重建必须得到同一 ID');
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('G3：旧 role 异常值不得静默忽略', (t) => {
  const dir = makeTempDir('committee-g3-');
  const file = path.join(dir, 'legacy.db');
  t.after(() => removeDir(dir));

  const db = createPoc01Database(file);
  insertLegacyEvent(db, { eventId: 'e1', rev: 1, eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '旧主体', kind: 'agent' } });
  insertLegacyEvent(db, { eventId: 'e2', rev: 2, eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '旧委员会', parentId: null } });
  insertLegacyEvent(db, {
    eventId: 'e3', rev: 3, eventType: 'MembershipGranted',
    payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1', role: '' }, // 空 role
  });
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 3, '2026-01-01T00:00:00.000Z');
  db.close();

  // 迁移会自动重建投影，异常 role 在打开/重建阶段就必须暴露，不得静默忽略
  assert.throws(
    () => { const s = openOrgStore({ file }); s.close(); },
    (e) => e.code === 'ORG_REPLAY_INVARIANT_VIOLATION',
  );
});

test('G4：旧 MembershipGranted 不带 role 时不生成职务', (t) => {
  const dir = makeTempDir('committee-g4-');
  const file = path.join(dir, 'legacy.db');
  t.after(() => removeDir(dir));

  const db = createPoc01Database(file);
  insertLegacyEvent(db, { eventId: 'e1', rev: 1, eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '旧主体', kind: 'agent' } });
  insertLegacyEvent(db, { eventId: 'e2', rev: 2, eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '旧委员会', parentId: null } });
  insertLegacyEvent(db, {
    eventId: 'e3', rev: 3, eventType: 'MembershipGranted',
    payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1' },
  });
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 3, '2026-01-01T00:00:00.000Z');
  db.close();

  const store = openOrgStore({ file });
  t.after(() => store.close());
  store.rebuildProjection();
  const org = createOrganizationService(store);
  assert.equal(org.listRoleDefinitions('c-1').length, 0);
  assert.equal(org.listRoleAssignments('m-1').length, 0);
});

test('G5：POC-01.1 库（user_version=2）迁移到 v3', (t) => {
  const dir = makeTempDir('committee-g5-');
  const file = path.join(dir, 'v2.db');
  t.after(() => removeDir(dir));

  // 先建 v2 结构：事件表带 request_hash，membership 仍带 role
  const db = openDatabase(file);
  db.exec(`
    CREATE TABLE org_event (
      event_id TEXT NOT NULL PRIMARY KEY, stream_id TEXT NOT NULL, stream_revision INTEGER NOT NULL,
      event_type TEXT NOT NULL, schema_version INTEGER NOT NULL, occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL, actor_ref TEXT NOT NULL, idempotency_key TEXT,
      payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, request_hash TEXT,
      UNIQUE (stream_id, stream_revision)
    );
    CREATE TABLE org_stream (stream_id TEXT NOT NULL PRIMARY KEY, current_revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE org_projection_principal (principal_id TEXT NOT NULL PRIMARY KEY, display_name TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE org_projection_committee (committee_id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, created_at TEXT NOT NULL);
    CREATE TABLE org_projection_membership (
      membership_id TEXT NOT NULL PRIMARY KEY, principal_id TEXT NOT NULL, committee_id TEXT NOT NULL,
      role TEXT NOT NULL, granted_at TEXT NOT NULL, revoked_at TEXT, UNIQUE (principal_id, committee_id, role)
    );
    CREATE TABLE org_projection_state (projection_name TEXT NOT NULL PRIMARY KEY, last_event_id TEXT, last_recorded_at TEXT, rebuilt_at TEXT);
  `);
  db.run(`INSERT INTO org_event VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    'e1', 'org', 1, 'PrincipalRegistered', 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    'a', null, JSON.stringify({ principalId: 'p-1', displayName: '主体', kind: 'agent' }), 'h1', 'r1');
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 1, '2026-01-01T00:00:00.000Z');
  db.run('INSERT INTO org_projection_principal VALUES (?,?,?,?)', 'p-1', '主体', 'agent', '2026-01-01T00:00:00.000Z');
  db.setUserVersion(2);
  db.close();

  const store = openOrgStore({ file });
  t.after(() => store.close());

  assert.equal(store.dbSchemaVersion, DB_SCHEMA_VERSION);
  assert.equal(store.readEvents().length, 1);
  assert.equal(store.readProjection().principals.length, 1);
  // 迁移后可以继续写新事件
  const org = createOrganizationService(store);
  org.createCommittee({ name: '新委员会', actorRef: 'test' });
  assert.equal(store.readEvents().length, 2);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('G6：新旧事件混合重放结果一致', (t) => {
  const dir = makeTempDir('committee-g6-');
  const file = path.join(dir, 'mixed.db');
  t.after(() => removeDir(dir));

  const db = createPoc01Database(file);
  insertLegacyEvent(db, { eventId: 'e1', rev: 1, eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '旧主体', kind: 'agent' } });
  insertLegacyEvent(db, { eventId: 'e2', rev: 2, eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '旧委员会', parentId: null } });
  insertLegacyEvent(db, {
    eventId: 'e3', rev: 3, eventType: 'MembershipGranted',
    payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1', role: 'member' },
  });
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 3, '2026-01-01T00:00:00.000Z');
  db.close();

  const store = openOrgStore({ file });
  t.after(() => store.close());
  const org = createOrganizationService(store);

  // 迁移后追加新格式事件
  org.registerPrincipal({ principalId: 'p-2', kind: 'agent', displayName: '新主体', actorRef: 'test' });
  org.defineRole({ committeeId: 'c-1', name: '秘书', scope: 'leadership', actorRef: 'test' });

  store.rebuildProjection();
  const before = {
    principals: org.listPrincipals(),
    committees: org.listCommittees(),
    memberships: org.listMembershipHistory('p-1', 'c-1'),
    roles: org.listRoleDefinitions('c-1'),
  };
  store.rebuildProjection();
  const after = {
    principals: org.listPrincipals(),
    committees: org.listCommittees(),
    memberships: org.listMembershipHistory('p-1', 'c-1'),
    roles: org.listRoleDefinitions('c-1'),
  };
  assert.deepEqual(after, before);
  assert.equal(store.verifyProjectionConsistency().ok, true);
  assert.equal(org.checkInvariants().ok, true);
});

test('G7：迁移后事件版本正确区分新旧', (t) => {
  const dir = makeTempDir('committee-g7-');
  const file = path.join(dir, 'ver.db');
  t.after(() => removeDir(dir));

  const db = createPoc01Database(file);
  insertLegacyEvent(db, { eventId: 'e1', rev: 1, eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '旧', kind: 'agent' } });
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 1, '2026-01-01T00:00:00.000Z');
  db.close();

  const store = openOrgStore({ file });
  t.after(() => store.close());
  const org = createOrganizationService(store);
  org.createCommittee({ name: '新委员会', actorRef: 'test' });

  const events = store.readEvents();
  assert.equal(events[0].schemaVersion, 1, '旧事件保持 v1');
  assert.equal(events[1].schemaVersion, EVENT_SCHEMA_VERSION, '新事件为当前版本');
  // 不硬编码具体版本号：版本随阶段升级（POC-05 起为 4）。
  // 关键是「旧事件保留旧版本，新事件用当前版本」这个语义。
  assert.ok(EVENT_SCHEMA_VERSION >= 3);
});

test('G8：未来版本库拒绝打开', (t) => {
  const dir = makeTempDir('committee-g8-');
  const file = path.join(dir, 'future.db');
  t.after(() => removeDir(dir));

  const store = openOrgStore({ file });
  store.close();
  const db = openDatabase(file);
  db.setUserVersion(DB_SCHEMA_VERSION + 3);
  db.close();

  assert.throws(() => openOrgStore({ file }), (e) => e.code === 'ORG_DB_SCHEMA_TOO_NEW');
});

test('G9：多次打开不重复迁移、数据不丢', (t) => {
  const dir = makeTempDir('committee-g9-');
  const file = path.join(dir, 'repeat.db');
  t.after(() => removeDir(dir));

  const db = createPoc01Database(file);
  insertLegacyEvent(db, { eventId: 'e1', rev: 1, eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '旧', kind: 'agent' } });
  db.run('INSERT INTO org_stream VALUES (?,?,?)', 'org', 1, '2026-01-01T00:00:00.000Z');
  db.close();

  for (let i = 0; i < 4; i += 1) {
    const store = openOrgStore({ file });
    assert.equal(store.dbSchemaVersion, DB_SCHEMA_VERSION);
    assert.equal(store.readEvents().length, 1, `第 ${i + 1} 次打开事件数应仍为 1`);
    assert.equal(store.readProjection().principals.length, 1);
    store.close();
  }
});

test('G10：inspectOrgStore 报告迁移后版本与五类计数', (t) => {
  const dir = makeTempDir('committee-g10-');
  const file = path.join(dir, 'insp.db');
  t.after(() => removeDir(dir));

  const { org, close } = makeOrg(t, 'committee-g10-');
  void org;
  close();
  // 用真实 store 造数据
  const store = openOrgStore({ file });
  const svc = createOrganizationService(store);
  svc.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体', actorRef: 'test' });
  const c = svc.createCommittee({ name: '委员会', actorRef: 'test' }).payload.committeeId;
  const m = svc.grantMembership({ principalId: 'p-1', committeeId: c, actorRef: 'test' }).payload.membershipId;
  const r = svc.defineRole({ committeeId: c, name: '委员', scope: 'member', actorRef: 'test' }).payload.roleDefinitionId;
  svc.assignRole({ membershipId: m, roleDefinitionId: r, assignedBy: 'p-1', actorRef: 'test' });
  store.close();

  const info = inspectOrgStore(file);
  assert.equal(info.dbSchemaVersion, DB_SCHEMA_VERSION);
  assert.equal(info.eventCount, 5);
  assert.equal(info.principalCount, 1);
  assert.equal(info.committeeCount, 1);
  assert.equal(info.membershipCount, 1);
  assert.equal(info.roleDefinitionCount, 1);
  assert.equal(info.roleAssignmentCount, 1);
  assert.equal(info.integrity.ok, true);
});

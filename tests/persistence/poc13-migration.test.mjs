// POC-13.1：v5→v6 / Work v6→v7 真实旧库迁移与异常路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { openDatabase } from '../../src/persistence/database-adapter.mjs';
import { runMigrations } from '../../src/persistence/migrations.mjs';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { openWorkStore } from '../../src/knowledge/work/work-store.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poc13-mig-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}
function columns(db, table) { return new Set(db.all(`PRAGMA table_info(${table})`).map((r) => r.name)); }

function downgradeOrgToV5(dir) {
  const db = openDatabase(path.join(dir, 'org.db'));
  try {
    db.exec('PRAGMA user_version = 5');
    for (const table of ['org_projection_agenda', 'org_projection_agenda_item', 'org_projection_resolution']) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    db.exec('ALTER TABLE org_projection_role_definition DROP COLUMN semantic_key');
    db.exec('ALTER TABLE org_projection_mandate DROP COLUMN basis_resolution_id');
    for (const col of ['agenda_id', 'agenda_content_hash']) db.exec(`ALTER TABLE org_projection_meeting DROP COLUMN ${col}`);
    for (const col of ['agenda_id', 'agenda_item_ids_json', 'proposal_ids_json', 'resolution_ids_json']) {
      db.exec(`ALTER TABLE org_projection_minutes DROP COLUMN ${col}`);
    }
  } finally { db.close(); }
}

test('PM1：v5 组织库升级到 v6，新增列/投影表且旧数据保留', async (t) => {
  const dir = tmp(t);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  const seed = c.bootstrap.seedSyntheticOrganization();
  c.__internal.store.appendEvent({
    streamId: 'org', eventType: 'RoleDefined', actorRef: 'system',
    payload: { roleDefinitionId: 'role-old', committeeId: seed.committeeId, name: '旧角色', scope: 'member' },
  });
  const before = c.__internal.store.readSnapshot();
  c.close();
  downgradeOrgToV5(dir);
  const store = openOrgStore({ file: path.join(dir, 'org.db') });
  t.after(() => { try { store.close(); } catch {} });
  const db = openDatabase(path.join(dir, 'org.db'));
  try {
    assert.equal(Number(db.get('PRAGMA user_version').user_version), 6);
    assert.ok(columns(db, 'org_projection_role_definition').has('semantic_key'));
    assert.ok(columns(db, 'org_projection_mandate').has('basis_resolution_id'));
    assert.ok(columns(db, 'org_projection_meeting').has('agenda_id'));
    assert.ok(columns(db, 'org_projection_meeting').has('agenda_content_hash'));
    assert.ok(columns(db, 'org_projection_minutes').has('resolution_ids_json'));
    for (const table of ['org_projection_agenda', 'org_projection_agenda_item', 'org_projection_resolution']) {
      assert.ok(db.get("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?", table));
    }
  } finally { db.close(); }
  const after = store.readSnapshot();
  assert.equal(after.committees.length, before.committees.length);
  assert.equal(after.roleDefinitions.length, before.roleDefinitions.length);
  assert.equal(after.roleDefinitions.some((r) => r.role_definition_id === 'role-old' && r.semantic_key === null), true, '旧 Role 不得补造 semanticKey');
  assert.equal(after.meetings.every((m) => (m.agenda_id ?? null) === null), true, '旧 Meeting 不得补造 Agenda');
  assert.equal(seed.committeeId.length > 0, true);
});

test('PM2：v5→v6 迁移中途失败必须整体回滚，不留下半迁移结构', (t) => {
  const dir = tmp(t);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  c.bootstrap.seedSyntheticOrganization();
  c.close();
  downgradeOrgToV5(dir);
  const db = openDatabase(path.join(dir, 'org.db'));
  t.after(() => { try { db.close(); } catch {} });
  // 注入一次 DDL 失败，验证事务整体回滚（不是依赖数据形状碰运气）。
  const realExec = db.exec.bind(db);
  db.exec = (sql) => {
    if (String(sql).includes('org_projection_meeting') && String(sql).includes('ADD COLUMN agenda_id')) {
      throw new Error('injected migration failure');
    }
    return realExec(sql);
  };
  assert.throws(() => runMigrations(db, 5, 6), /injected migration failure/);
  assert.equal(columns(db, 'org_projection_role_definition').has('semantic_key'), false, '前序 ALTER 必须回滚');
  assert.equal(columns(db, 'org_projection_meeting').has('agenda_id'), false, '前序 ALTER 必须回滚');
});

test('PM3：Work v6→v7 旧工单升级后新列存在且旧数据为 NULL', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'work.db');
  const ws = openWorkStore({ file });
  ws.insertWork({
    workId: 'w-old', projectId: 'p1', committeeId: 'c1', title: '旧工单', objective: 'o', status: 'ready',
    createdBy: 'principal:root', allowedSourceIds: [], contextManifestId: null, acceptanceCriteria: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  ws.close();
  const db = openDatabase(file);
  try {
    db.exec('PRAGMA user_version = 6');
    for (const col of ['resolution_id', 'agenda_item_id', 'mandate_id']) db.exec(`ALTER TABLE work_package DROP COLUMN ${col}`);
  } finally { db.close(); }
  const upgraded = openWorkStore({ file });
  t.after(() => { try { upgraded.close(); } catch {} });
  const row = upgraded.getWork('w-old');
  assert.equal(row.resolutionId, null);
  assert.equal(row.agendaItemId, null);
  assert.equal(row.mandateId, null);
  const verify = openDatabase(file);
  try {
    assert.equal(Number(verify.get('PRAGMA user_version').user_version), 7);
    for (const col of ['resolution_id', 'agenda_item_id', 'mandate_id']) assert.ok(columns(verify, 'work_package').has(col));
  } finally { verify.close(); }
});

test('PM4：非法 Agenda/Resolution 事件 payload 在写入前被拒绝', async (t) => {
  const dir = tmp(t);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} });
  c.bootstrap.seedSyntheticOrganization();
  const store = c.__internal.store;
  const before = store.readEvents('org').length;
  assert.throws(() => store.appendEvent({
    streamId: 'org', eventType: 'AgendaCreated', actorRef: 'system',
    payload: { agendaId: 'a1', meetingId: 'm1', committeeId: 'c1', revision: 1, status: 'amended', contentHash: 'x' },
  }), (e) => e.code === 'ORG_INVALID_INPUT');
  assert.equal(store.readEvents('org').length, before, '非法 payload 不得落库');
});

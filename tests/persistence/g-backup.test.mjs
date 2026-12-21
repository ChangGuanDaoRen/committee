// 测试 G：备份与恢复 —— 备份到隔离目录，恢复后事件数、Projection 与一致性都必须吻合。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openOrgStore, inspectOrgStore } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath, sampleEvents } from './helpers.mjs';

test('G1：备份文件可独立打开，事件与投影完整', async (t) => {
  const dir = makeTempDir('committee-g1-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);
  const before = store.readProjection();

  const backupFile = path.join(dir, 'backup', 'org-backup.db');
  const info = await store.backupTo(backupFile);

  assert.ok(fs.existsSync(backupFile));
  assert.equal(info.bytes > 0, true);

  const inspected = inspectOrgStore(backupFile);
  assert.equal(inspected.integrity.ok, true);
  assert.equal(inspected.eventCount, 3);
  assert.equal(inspected.principalCount, before.principals.length);
  assert.equal(inspected.committeeCount, before.committees.length);
  assert.equal(inspected.membershipCount, before.memberships.length);

  // 打开备份，投影与源库一致
  const restored = openOrgStore({ file: backupFile });
  t.after(() => restored.close());
  assert.deepEqual(restored.readProjection(), before);
  assert.equal(restored.verifyProjectionConsistency().ok, true);
});

test('G2：在隔离目录恢复后可以继续写入（不是只读快照）', async (t) => {
  const dir = makeTempDir('committee-g2-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);
  const backupFile = path.join(dir, 'backup', 'snapshot.db');
  await store.backupTo(backupFile);

  const restored = openOrgStore({ file: backupFile });
  t.after(() => restored.close());

  assert.equal(restored.currentRevision('org'), 3);
  const appended = restored.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-2', displayName: '恢复后新增', kind: 'agent' },
    expectedRevision: 3,
  });
  assert.equal(appended.event.streamRevision, 4);
  assert.equal(restored.readEvents('org').length, 4);
  // 源库不受影响
  assert.equal(store.readEvents('org').length, 3, '备份后源库不应被恢复库的写入影响');
});

test('G3：损坏后可从备份恢复，恢复库与备份时刻一致', async (t) => {
  const dir = makeTempDir('committee-g3-');
  const file = dbPath(dir);
  const store = openOrgStore({ file });
  for (const event of sampleEvents()) store.appendEvent(event);
  const snapshot = store.readProjection();
  const backupFile = path.join(dir, 'backup', 'point-in-time.db');
  await store.backupTo(backupFile);
  const backupBytes = fs.readFileSync(backupFile);
  store.close();

  // 破坏主库
  const raw = Buffer.from(fs.readFileSync(file));
  for (let i = 4096 * 2; i < Math.min(raw.length, 4096 * 2 + 600); i += 1) raw[i] = 0xff;
  fs.writeFileSync(file, raw);

  // 从备份恢复到一个全新文件
  const recoveredFile = path.join(dir, 'recovered.db');
  fs.copyFileSync(backupFile, recoveredFile);
  const recovered = openOrgStore({ file: recoveredFile });
  t.after(() => { recovered.close(); removeDir(dir); });

  assert.equal(recovered.checkIntegrity().ok, true);
  assert.equal(recovered.readEvents('org').length, 3);
  assert.deepEqual(recovered.readProjection(), snapshot, '恢复库投影必须与备份时刻一致');
  assert.equal(recovered.verifyProjectionConsistency().ok, true);

  // 备份文件本身未被恢复过程改动
  assert.deepEqual(fs.readFileSync(backupFile), backupBytes);
});

test('G4：连续多次备份互不覆盖，各自内容正确', async (t) => {
  const dir = makeTempDir('committee-g4-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  const snapshots = [];
  for (let i = 0; i < 3; i += 1) {
    store.appendEvent({
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: `p-${i}`, displayName: `主体${i}`, kind: 'agent' },
    });
    const target = path.join(dir, 'backups', `snap-${i}.db`);
    await store.backupTo(target);
    snapshots.push({ file: target, expected: i + 1 });
  }

  for (const { file, expected } of snapshots) {
    const inspected = inspectOrgStore(file);
    assert.equal(inspected.eventCount, expected, `${path.basename(file)} 应含 ${expected} 条事件`);
    assert.equal(inspected.integrity.ok, true);
  }
});

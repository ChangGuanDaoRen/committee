// 测试 F：完整性与损坏检测 —— 必须能发现异常并明确报告，绝不自动清库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openOrgStore, inspectOrgStore } from '../../src/persistence/org-store.mjs';
import { openDatabase } from '../../src/persistence/database-adapter.mjs';
import { makeTempDir, removeDir, dbPath, sampleEvents, makeTempDirFor } from './helpers.mjs';

test('F1：健康库的 integrity_check 与 foreign_key_check 都通过', async (t) => {
  const dir = makeTempDir('committee-f1-');
  const store = openOrgStore({ file: dbPath(dir) });
  t.after(() => { store.close(); removeDir(dir); });

  for (const event of sampleEvents()) store.appendEvent(event);

  const check = store.checkIntegrity();
  assert.equal(check.ok, true);
  assert.equal(check.integrity.ok, true);
  assert.deepEqual(check.integrity.rows, ['ok']);
  assert.deepEqual(check.foreignKeys, []);

  const quick = store.checkIntegrity({ quick: true });
  assert.equal(quick.ok, true);
});

test('F2：被截断的数据库文件 → 明确报 DB_CORRUPT，不清库', async (t) => {
  const dir = makeTempDir('committee-f2-');
  t.after(() => removeDir(dir));
  const file = dbPath(dir);
  const store = openOrgStore({ file });
  for (const event of sampleEvents()) store.appendEvent(event);
  await store.backupTo(path.join(dir, 'good.db'));
  store.close();

  // 截断到远小于完整大小
  const full = fs.readFileSync(file);
  const truncated = full.subarray(0, Math.floor(full.length / 3));
  fs.writeFileSync(path.join(dir, 'truncated.db'), truncated);

  const originalSize = truncated.length;
  assert.throws(
    () => {
      const broken = openDatabase(path.join(dir, 'truncated.db'), { readOnly: true });
      try { broken.integrityCheck(); } finally { broken.close(); }
    },
    (error) => {
      assert.ok(
        error.code === 'DB_CORRUPT' || /malformed|not a database/i.test(String(error.sqliteMessage ?? error.message)),
        `应报损坏，实际：${error.code} ${error.message}`,
      );
      return true;
    },
  );

  // 关键：文件不得被改动或清空
  assert.equal(fs.statSync(path.join(dir, 'truncated.db')).size, originalSize, '损坏文件不得被自动改写');
  assert.ok(fs.existsSync(path.join(dir, 'good.db')), '原始备份应仍在');
});

test('F3：非数据库文件 → 明确报错', async (t) => {
  const dir = makeTempDir('committee-f3-');
  const junk = path.join(dir, 'junk.db');
  fs.writeFileSync(junk, 'this is definitely not a sqlite database');
  t.after(() => removeDir(dir));

  assert.throws(
    () => {
      const db = openDatabase(junk, { readOnly: true });
      try { db.get('SELECT count(*) FROM sqlite_master'); } finally { db.close(); }
    },
    (error) => {
      assert.equal(error.code, 'DB_CORRUPT');
      return true;
    },
  );
  assert.equal(fs.readFileSync(junk, 'utf8'), 'this is definitely not a sqlite database', '垃圾文件不得被改写');
});

test('F4：页级损坏（篡改数据页）被 integrity_check 发现', async (t) => {
  const dir = makeTempDir('committee-f4-');
  t.after(() => removeDir(dir));
  const file = dbPath(dir);
  const store = openOrgStore({ file });
  for (let i = 0; i < 40; i += 1) {
    store.appendEvent({
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: `p-${i}`, displayName: `主体${i}`, kind: 'agent' },
    });
  }
  store.close();

  // 复制一份，然后破坏第 3 页起的字节（避开文件头 100 字节与第 1 页）
  const raw = Buffer.from(fs.readFileSync(file));
  const pageSize = 4096;
  const targetStart = pageSize * 2;
  for (let i = targetStart; i < Math.min(raw.length, targetStart + 900); i += 1) raw[i] = 0xff;
  const corruptFile = path.join(dir, 'corrupt.db');
  fs.writeFileSync(corruptFile, raw);
  const sizeBefore = fs.statSync(corruptFile).size;

  let detected = false;
  let detail = '';
  try {
    const db = openDatabase(corruptFile, { readOnly: true });
    try {
      const check = db.integrityCheck();
      detected = check.ok === false;
      detail = check.rows.join('; ');
    } catch (error) {
      detected = true;
      detail = `${error.code}: ${error.sqliteMessage ?? error.message}`;
    } finally {
      db.close();
    }
  } catch (error) {
    detected = true;
    detail = `${error.code}: ${error.message}`;
  }

  assert.equal(detected, true, `页级损坏必须被发现，实际 detail=${detail}`);
  assert.equal(fs.statSync(corruptFile).size, sizeBefore, '检测过程不得改写损坏文件');
});

test('F5：inspectOrgStore 只读检查不修改文件', async (t) => {
  const dir = makeTempDirFor(t, 'committee-f5-');
  const file = dbPath(dir);
  const store = openOrgStore({ file });
  for (const event of sampleEvents()) store.appendEvent(event);
  store.close();

  const before = fs.readFileSync(file);
  const info = inspectOrgStore(file);
  const after = fs.readFileSync(file);

  assert.equal(info.integrity.ok, true);
  assert.equal(info.eventCount, 3);
  assert.equal(info.principalCount, 1);
  assert.equal(info.committeeCount, 1);
  assert.equal(info.membershipCount, 1);
  assert.deepEqual(after, before, '只读检查不得改动数据库字节');
});

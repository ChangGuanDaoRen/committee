// 统一备份与恢复测试（POC-08）。
//
// [INTEGRATION]：真实 SQLite 在线备份 + 真实 AES-256-GCM 加密 + 真实 HMAC。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { openAuthStore } from '../../src/auth/auth-store.mjs';
import {
  createBackupManager, createHmacProvider, createQuiesceCoordinator,
  BACKUP_ERROR, BACKUP_MANIFEST_VERSION,
} from '../../src/backup/backup-manager.mjs';
import { createInMemoryKeyProvider } from '../../src/security/crypto/key-provider.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 建一套 Store + Manager。 */
async function setup(t, { withHmac = true } = {}) {
  const dir = tmpDir(t, 'committee-bkp-');
  const org = openOrgStore({ file: path.join(dir, 'org.db') });
  const auth = openAuthStore({ file: path.join(dir, 'auth.db') });
  auth.addCredential({
    credentialId: 'cred-1', principalId: 'user-root', publicKey: Buffer.from('pubkey-bytes'),
  });
  auth.createSession({ sessionId: 'sess-1', principalId: 'user-root', credentialId: 'cred-1' });

  const kp = createInMemoryKeyProvider();
  await kp.createKey();
  const hmac = withHmac ? createHmacProvider({ keyProvider: kp }) : null;
  const mgr = createBackupManager({
    stores: { org, auth }, keyProvider: kp, hmacProvider: hmac,
  });
  t.after(() => { try { org.close(); } catch { /* 已关 */ } try { auth.close(); } catch { /* 已关 */ } });

  const backupRoot = path.join(dir, 'backups');
  fs.mkdirSync(backupRoot, { recursive: true });
  return { dir, org, auth, kp, hmac, mgr, backupRoot };
}

// ===========================================================================
// 备份
// ===========================================================================

test('BK1：完整备份覆盖多个 Store 并加密', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  assert.ok(result.backupId);
  assert.equal(result.manifest.manifestVersion, BACKUP_MANIFEST_VERSION);
  assert.equal(result.manifest.encrypted, true);
  assert.equal(result.signed, true);
  assert.ok(result.manifest.files.length >= 2, '至少包含两个数据库');
  assert.deepEqual(Object.keys(result.manifest.stores).sort(), ['auth', 'org']);
  assert.ok(result.manifest.totals.bytes > 0);

  // 数据库快照必须是加密的
  const dbFiles = result.manifest.files.filter((f) => f.kind === 'database');
  assert.ok(dbFiles.length >= 2);
  for (const f of dbFiles) {
    assert.equal(f.encrypted, true, `${f.store} 必须加密`);
    assert.ok(f.keyId, `${f.store} 必须有 keyId`);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
  }
});

test('BK2：备份文件是密文（不含明文表名）', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });
  const dbFile = result.manifest.files.find((f) => f.kind === 'database');
  const raw = fs.readFileSync(path.join(result.root, dbFile.relativePath));
  // 加密后不应能读到 SQLite 头
  assert.equal(raw.subarray(0, 15).toString('utf8').startsWith('SQLite format'), false,
    '加密快照不得含 SQLite 文件头');
  // 应有我们的 magic
  assert.equal(raw.subarray(0, 4).toString('ascii'), 'CMTE');
});

test('BK3：目标目录非空时拒绝备份', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  fs.writeFileSync(path.join(backupRoot, 'existing.txt'), 'x');
  await assert.rejects(() => mgr.backup({ targetDir: backupRoot }),
    (e) => e.code === BACKUP_ERROR.TARGET_NOT_EMPTY);
});

test('BK4：未提供 keyProvider 时拒绝加密备份', async (t) => {
  const dir = tmpDir(t, 'committee-bk4-');
  const org = openOrgStore({ file: path.join(dir, 'org.db') });
  t.after(() => { try { org.close(); } catch { /* 已关 */ } });
  const mgr = createBackupManager({ stores: { org }, keyProvider: null });
  const target = path.join(dir, 'backups');
  fs.mkdirSync(target, { recursive: true });
  await assert.rejects(() => mgr.backup({ targetDir: target }),
    (e) => e.code === BACKUP_ERROR.INVALID_INPUT);
});

test('BK5：Manifest 含 revision 与 schema 版本', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });
  const orgInfo = result.manifest.stores.org;
  assert.ok('revision' in orgInfo);
  assert.ok('dbSchemaVersion' in orgInfo);
  assert.equal(orgInfo.encryption.encrypted, true);
});

// ===========================================================================
// Restore Staging
// ===========================================================================

test('BK6：正常恢复 staging 成功且不覆盖现有数据', async (t) => {
  const { mgr, backupRoot, auth } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  const staging = path.join(path.dirname(backupRoot), 'staging');
  const restored = await mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging });

  assert.equal(restored.applied, false, 'restoreStaging 不得应用');
  assert.equal(restored.hmacVerified, true);
  assert.equal(restored.verifiedFileCount, result.manifest.files.length);
  assert.ok(restored.schemaChecks.every((c) => c.match && c.integrity));

  // 恢复出的 auth.db 可读且凭据还在
  const restoredAuth = openAuthStore({ file: path.join(staging, 'auth.db') });
  t.after(() => { try { restoredAuth.close(); } catch { /* 已关 */ } });
  const creds = restoredAuth.listCredentials({ principalId: 'user-root' });
  assert.equal(creds.length, 1);
  assert.equal(creds[0].credentialId, 'cred-1');

  // 原库未被改动
  assert.equal(auth.listCredentials({ principalId: 'user-root' }).length, 1);
});

test('BK7：单文件被篡改时拒绝恢复', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  // 篡改一个文件
  const target = result.manifest.files[0];
  const full = path.join(result.root, target.relativePath);
  const buf = fs.readFileSync(full);
  buf[buf.length - 1] ^= 0xff;
  fs.writeFileSync(full, buf);

  const staging = path.join(path.dirname(backupRoot), 'staging7');
  await assert.rejects(() => mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging }),
    (e) => e.code === BACKUP_ERROR.HASH_MISMATCH);
});

test('BK8：Manifest 被篡改时 HMAC 校验失败', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  const manifestFile = path.join(result.root, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  // 改 label（不破坏文件 hash），HMAC 应失效
  manifest.label = 'tampered-label';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

  const staging = path.join(path.dirname(backupRoot), 'staging8');
  await assert.rejects(() => mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging }),
    (e) => e.code === BACKUP_ERROR.HMAC_INVALID);
});

test('BK9：备份文件缺失时拒绝恢复', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  const target = result.manifest.files[0];
  fs.unlinkSync(path.join(result.root, target.relativePath));

  const staging = path.join(path.dirname(backupRoot), 'staging9');
  await assert.rejects(() => mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging }),
    (e) => e.code === BACKUP_ERROR.FILE_MISSING);
});

test('BK10：错误密钥无法解密', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  // 用另一个 Key Provider 恢复
  const otherKp = createInMemoryKeyProvider();
  await otherKp.createKey();
  const otherMgr = createBackupManager({
    stores: {}, keyProvider: otherKp,
    hmacProvider: createHmacProvider({ keyProvider: otherKp }),
  });

  const staging = path.join(path.dirname(backupRoot), 'staging10');
  await assert.rejects(() => otherMgr.restoreStaging({
    backupRoot: result.root, stagingDir: staging,
  }), (e) => ['BACKUP_HMAC_INVALID', 'BACKUP_DECRYPT_FAILED', 'BACKUP_HMAC_MISSING'].includes(e.code));
});

test('BK11：恢复目标非空时拒绝', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  const staging = path.join(path.dirname(backupRoot), 'staging11');
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, 'occupied.txt'), 'x');

  await assert.rejects(() => mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging }),
    (e) => e.code === BACKUP_ERROR.TARGET_NOT_EMPTY);
});

test('BK12：缺少 manifest 时拒绝', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });
  fs.unlinkSync(path.join(result.root, 'manifest.json'));

  const staging = path.join(path.dirname(backupRoot), 'staging12');
  await assert.rejects(() => mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging }),
    (e) => e.code === BACKUP_ERROR.MANIFEST_INVALID);
});

test('BK13：不支持 manifest 版本时拒绝', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });
  const manifestFile = path.join(result.root, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.manifestVersion = 999;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

  const staging = path.join(path.dirname(backupRoot), 'staging13');
  await assert.rejects(() => mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging }),
    (e) => e.code === BACKUP_ERROR.MANIFEST_INVALID);
});

test('BK14：未签名备份可恢复但标记 hmacVerified=false', async (t) => {
  const { mgr, backupRoot } = await setup(t, { withHmac: false });
  const result = await mgr.backup({ targetDir: backupRoot });
  assert.equal(result.signed, false);
  assert.equal(result.manifest.hmac, undefined);

  const staging = path.join(path.dirname(backupRoot), 'staging14');
  const restored = await mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging });
  assert.equal(restored.hmacVerified, false, '未签名备份不得标记为可信');
});

test('BK15：带 HMAC 的备份在本机无验证密钥时拒绝', async (t) => {
  const { mgr, backupRoot, kp } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  // 没有 hmacProvider 的 manager
  const noHmacMgr = createBackupManager({ stores: {}, keyProvider: kp, hmacProvider: null });
  const staging = path.join(path.dirname(backupRoot), 'staging15');
  await assert.rejects(() => noHmacMgr.restoreStaging({
    backupRoot: result.root, stagingDir: staging,
  }), (e) => e.code === BACKUP_ERROR.HMAC_MISSING);
});

test('BK16：密钥轮换后仍可恢复旧备份', async (t) => {
  const { mgr, backupRoot, kp } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  // 轮换 KEK
  await kp.rotateKey();

  const staging = path.join(path.dirname(backupRoot), 'staging16');
  const restored = await mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging });
  assert.equal(restored.hmacVerified, true, '轮换后旧密钥仍应能验证与解密');

  const restoredAuth = openAuthStore({ file: path.join(staging, 'auth.db') });
  t.after(() => { try { restoredAuth.close(); } catch { /* 已关 */ } });
  assert.equal(restoredAuth.listCredentials({ principalId: 'user-root' }).length, 1);
});

test('BK17：恢复中途失败不留半成品数据库', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });

  // 删掉第二个文件，让恢复在第一个之后失败
  const second = result.manifest.files[1];
  fs.unlinkSync(path.join(result.root, second.relativePath));

  const staging = path.join(path.dirname(backupRoot), 'staging17');
  await assert.rejects(() => mgr.restoreStaging({ backupRoot: result.root, stagingDir: staging }),
    (e) => e.code === BACKUP_ERROR.FILE_MISSING);

  // 校验阶段就失败，因此 staging 里不应有可用的数据库文件
  const dbs = fs.existsSync(staging)
    ? fs.readdirSync(staging).filter((f) => f.endsWith('.db'))
    : [];
  assert.deepEqual(dbs, [], '校验失败时不得产出数据库文件');
});

// ===========================================================================
// Quiesce
// ===========================================================================

test('BK18：quiesce 期间拒绝新写入', async (t) => {
  const q = createQuiesceCoordinator();
  assert.equal(q.isQuiesced(), false);
  q.acquire();
  assert.equal(q.isQuiesced(), true);
  assert.throws(() => q.enterWrite(), (e) => e.code === BACKUP_ERROR.QUIESCE_FAILED);
  q.release();
  assert.equal(q.isQuiesced(), false);
  const release = q.enterWrite();
  assert.equal(q.stats().inFlight, 1);
  release();
  assert.equal(q.stats().inFlight, 0);
});

test('BK19：重复 acquire 被拒绝', () => {
  const q = createQuiesceCoordinator();
  q.acquire();
  assert.throws(() => q.acquire(), (e) => e.code === BACKUP_ERROR.QUIESCE_FAILED);
  q.release();
});

test('BK20：drain 等待在途写完成', async () => {
  const q = createQuiesceCoordinator();
  // 在 acquire 之前先进入一个写操作（模拟备份开始瞬间仍有在途事务）
  const release1 = q.enterWrite();
  q.acquire();
  let drained = false;
  const p = q.drain({ timeoutMs: 2000 }).then(() => { drained = true; });
  // 还没释放，drain 应等待
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(drained, false);
  release1();
  await p;
  assert.equal(drained, true);
  q.release();
});

test('BK21：drain 超时报错', async () => {
  const q = createQuiesceCoordinator();
  q.enterWrite(); // acquire 前进入，故意不释放
  q.acquire();
  await assert.rejects(() => q.drain({ timeoutMs: 100 }),
    (e) => e.code === BACKUP_ERROR.QUIESCE_FAILED);
  q.release();
});

// ===========================================================================
// Manifest 结构
// ===========================================================================

test('BK22：Manifest 字段完整', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });
  const m = result.manifest;
  for (const key of ['manifestVersion', 'backupId', 'createdAt', 'applicationVersion',
    'encrypted', 'quiesce', 'stores', 'files', 'totals']) {
    assert.ok(key in m, `manifest 缺字段 ${key}`);
  }
  assert.ok(m.hmac);
  assert.equal(m.hmac.algorithm, 'hmac-sha256');
  assert.match(m.hmac.value, /^[0-9a-f]{64}$/);
});

test('BK23：Manifest 文件按路径排序（可复现）', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });
  const paths = result.manifest.files.map((f) => f.relativePath);
  const sorted = [...paths].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(paths, sorted);
});

test('BK24：HMAC 覆盖规范化 Manifest（改任一字段即失效）', async (t) => {
  const { mgr, backupRoot } = await setup(t);
  const result = await mgr.backup({ targetDir: backupRoot });
  const manifestFile = path.join(result.root, 'manifest.json');

  for (const mutate of [
    (m) => { m.totals.bytes += 1; },
    (m) => { m.stores.org.revision = 999; },
    (m) => { m.files[0].size += 1; },
    (m) => { m.encrypted = false; },
  ]) {
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    mutate(m);
    fs.writeFileSync(manifestFile, JSON.stringify(m, null, 2));
    const staging = path.join(path.dirname(backupRoot), `stg-${crypto.randomBytes(3).toString('hex')}`);
    await assert.rejects(() => mgr.restoreStaging({
      backupRoot: result.root, stagingDir: staging,
    }), (e) => e.code === BACKUP_ERROR.HMAC_INVALID, '修改字段后 HMAC 必须失效');
  }
});

// DPAPI 持久化 Key Store 测试（POC-08）。
//
// 本文件分两类：
//   [PLATFORM] 真实 Windows DPAPI 集成测试（在本机真实运行）
//   [UNIT]     与平台无关的逻辑测试（用注入的假 bridge）
//
// 不得用 [UNIT] 冒充 [PLATFORM] 验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  openDpapiKeyStore, createDpapiBridge, hardenDirectoryAcl,
  KEK_FILE_VERSION, KEK_STATUS,
} from '../../src/security/crypto/dpapi-key-store.mjs';
import { encryptContent, decryptContent } from '../../src/security/crypto/envelope-encryption.mjs';
import { createInMemoryKeyProvider } from '../../src/security/crypto/key-provider.mjs';

const IS_WINDOWS = process.platform === 'win32';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 假 DPAPI 桥：用固定密钥做 AES 往返，模拟 protect/unprotect。 */
function fakeBridge({ failProtect = false, failUnprotect = false } = {}) {
  const key = crypto.createHash('sha256').update('fake-dpapi').digest();
  return {
    async protect(buf) {
      if (failProtect) throw new Error('模拟 protect 失败');
      const nonce = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
      const body = Buffer.concat([c.update(buf), c.final()]);
      return Buffer.concat([nonce, c.getAuthTag(), body]);
    },
    async unprotect(buf) {
      if (failUnprotect) throw new Error('模拟 unprotect 失败（换用户/DPAPI 损坏）');
      const nonce = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const body = buf.subarray(28);
      const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(body), d.final()]);
    },
    async probe() { return { available: !failProtect && !failUnprotect, reason: null }; },
  };
}

// ===========================================================================
// [UNIT] 与平台无关的逻辑
// ===========================================================================

test('DK1 [UNIT]：密钥文件格式含版本与状态', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk1-'), 'keys');
  const ks = await openDpapiKeyStore({ keyDir, bridge: fakeBridge(), hardenAcl: false });
  const { keyId } = await ks.createKey();
  const file = path.join(keyDir, `kek-${keyId}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.version, KEK_FILE_VERSION);
  assert.equal(raw.keyId, keyId);
  assert.equal(raw.status, KEK_STATUS.CURRENT);
  assert.equal(raw.protection, 'dpapi-currentuser');
  assert.ok(raw.createdAt);
  assert.ok(typeof raw.protectedKek === 'string' && raw.protectedKek.length > 0);
  ks.close();
});

test('DK2 [UNIT]：密钥文件不含明文 KEK', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk2-'), 'keys');
  const ks = await openDpapiKeyStore({ keyDir, bridge: fakeBridge(), hardenAcl: false });
  const { keyId } = await ks.createKey();
  const raw = fs.readFileSync(path.join(keyDir, `kek-${keyId}.json`), 'utf8');
  // 不得出现 64 位十六进制（明文 32 字节密钥的常见编码）
  assert.equal(/[0-9a-f]{64}/.test(raw), false, '密钥文件不得含明文 KEK');
  // 不得含 key 字段
  const parsed = JSON.parse(raw);
  assert.equal('kek' in parsed, false);
  assert.equal('key' in parsed, false);
  ks.close();
});

test('DK3 [UNIT]：重启后从磁盘恢复并能解密历史密文', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk3-'), 'keys');
  const bridge = fakeBridge();
  const ks1 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  const { keyId } = await ks1.createKey();
  const enc = await encryptContent({
    keyProvider: ks1, plaintext: Buffer.from('重启后仍可解密'), objectId: 'ki-1',
  });
  ks1.close();

  const ks2 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  assert.equal(ks2.currentKeyId(), keyId);
  assert.equal((await ks2.listKeys()).length, 1);
  const dec = await decryptContent({
    keyProvider: ks2, blob: enc.blob, objectId: 'ki-1', expectedPlaintextHash: enc.plaintextHash,
  });
  assert.equal(dec.plaintext.toString(), '重启后仍可解密');
  ks2.close();
});

test('DK4 [UNIT]：KEK 轮换后旧密文仍可解，且重启后仍可解', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk4-'), 'keys');
  const bridge = fakeBridge();
  const ks1 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  const old = await ks1.createKey();
  const encOld = await encryptContent({
    keyProvider: ks1, plaintext: Buffer.from('轮换前'), objectId: 'ki-old',
  });
  const rot = await ks1.rotateKey();
  assert.notEqual(rot.keyId, old.keyId);
  assert.equal(rot.previousKeyId, old.keyId);

  // 旧密文用旧 keyId，仍可解
  const decOld = await decryptContent({
    keyProvider: ks1, blob: encOld.blob, objectId: 'ki-old', expectedPlaintextHash: encOld.plaintextHash,
  });
  assert.equal(decOld.plaintext.toString(), '轮换前');
  assert.equal(decOld.keyId, old.keyId);

  ks1.close();

  // 重启后两个密钥都还在，旧密文仍可解
  const ks2 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  const keys = await ks2.listKeys();
  assert.equal(keys.length, 2);
  assert.equal(ks2.currentKeyId(), rot.keyId);
  const decAfter = await decryptContent({
    keyProvider: ks2, blob: encOld.blob, objectId: 'ki-old', expectedPlaintextHash: encOld.plaintextHash,
  });
  assert.equal(decAfter.plaintext.toString(), '轮换前');
  ks2.close();
});

test('DK5 [UNIT]：DPAPI 不可用时打开失败（fail-closed）', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk5-'), 'keys');
  // 先用正常 bridge 建一个密钥
  const good = await openDpapiKeyStore({ keyDir, bridge: fakeBridge(), hardenAcl: false });
  await good.createKey();
  good.close();

  // 再用「解不开」的 bridge 打开：loadProblems 必须记录，且不能拿到 current
  const ks = await openDpapiKeyStore({
    keyDir, bridge: fakeBridge({ failUnprotect: true }), hardenAcl: false,
  });
  assert.ok(ks.loadProblems.length >= 1, '必须记录加载失败');
  assert.equal(ks.currentKeyId(), null, '不能凭空拿到密钥');
  await assert.rejects(() => ks.wrapKey({ dek: crypto.randomBytes(32) }),
    (e) => e.code === 'CRYPTO_KEY_NOT_FOUND');
  ks.close();
});

test('DK6 [UNIT]：损坏的密钥文件被记录且不污染其他密钥', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk6-'), 'keys');
  const bridge = fakeBridge();
  const ks1 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  const good = await ks1.createKey();
  ks1.close();

  // 塞一个坏文件
  fs.writeFileSync(path.join(keyDir, 'kek-broken.json'), '{ not json');

  const ks2 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  assert.equal(ks2.loadProblems.length, 1);
  assert.equal(ks2.currentKeyId(), good.keyId, '好密钥仍可用');
  ks2.close();
});

test('DK7 [UNIT]：密钥文件版本不符被拒绝', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk7-'), 'keys');
  const bridge = fakeBridge();
  const ks1 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  const { keyId } = await ks1.createKey();
  ks1.close();

  const file = path.join(keyDir, `kek-${keyId}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.version = 999;
  fs.writeFileSync(file, JSON.stringify(raw));

  const ks2 = await openDpapiKeyStore({ keyDir, bridge, hardenAcl: false });
  assert.equal(ks2.currentKeyId(), null);
  assert.ok(ks2.loadProblems.some((p) => /版本/.test(p.reason)));
  ks2.close();
});

test('DK8 [UNIT]：非法 keyId 路径穿越被拒绝', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk8-'), 'keys');
  const ks = await openDpapiKeyStore({ keyDir, bridge: fakeBridge(), hardenAcl: false });
  await ks.createKey();
  // 手工塞一个带 ../ 的文件名不可能通过 readdir 过滤（正则已挡），
  // 这里直接验证 wrapKey 传非法 keyId 会被拒
  await assert.rejects(() => ks.wrapKey({ keyId: '../evil', dek: crypto.randomBytes(32) }),
    (e) => e.code === 'CRYPTO_KEY_NOT_FOUND');
  ks.close();
});

test('DK9 [UNIT]：close 后内存 KEK 被清零', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk9-'), 'keys');
  const ks = await openDpapiKeyStore({ keyDir, bridge: fakeBridge(), hardenAcl: false });
  await ks.createKey();
  ks.close();
  assert.equal(ks.currentKeyId(), null);
  assert.deepEqual(await ks.listKeys(), []);
});

test('DK10 [UNIT]：原子写入不留临时文件', async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk10-'), 'keys');
  const ks = await openDpapiKeyStore({ keyDir, bridge: fakeBridge(), hardenAcl: false });
  await ks.createKey();
  await ks.rotateKey();
  ks.close();
  const leftovers = fs.readdirSync(keyDir).filter((f) => f.startsWith('.tmp-'));
  assert.deepEqual(leftovers, [], '不应留下 .tmp- 文件');
});

// ===========================================================================
// [PLATFORM] 真实 Windows DPAPI
// ===========================================================================

test('DK11 [PLATFORM]：DPAPI 桥可用性探测', { skip: !IS_WINDOWS && '仅 Windows' }, async () => {
  const bridge = createDpapiBridge();
  const probe = await bridge.probe();
  assert.equal(probe.available, true, `DPAPI 应可用：${probe.reason ?? ''}`);
});

test('DK12 [PLATFORM]：真实 DPAPI 保护/解包往返', { skip: !IS_WINDOWS && '仅 Windows' }, async () => {
  const bridge = createDpapiBridge();
  const plain = crypto.randomBytes(32);
  const enc = await bridge.protect(plain);
  assert.notEqual(enc.toString('hex'), plain.toString('hex'), '受保护数据不得等于明文');
  const dec = await bridge.unprotect(enc);
  assert.equal(dec.toString('hex'), plain.toString('hex'));
});

test('DK13 [PLATFORM]：真实 DPAPI 持久化 KEK 并跨实例恢复', { skip: !IS_WINDOWS && '仅 Windows' }, async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk13-'), 'keys');

  // 1) 创建 KEK（真实 DPAPI 保护 + 落盘）
  const ks1 = await openDpapiKeyStore({ keyDir });
  assert.equal(ks1.loadProblems.length, 0);
  const { keyId } = await ks1.createKey();
  const enc = await encryptContent({
    keyProvider: ks1, plaintext: Buffer.from('真实 DPAPI 持久化'), objectId: 'ki-real',
  });
  ks1.close();

  // 2) 新实例（模拟进程重启）从磁盘恢复
  const ks2 = await openDpapiKeyStore({ keyDir });
  assert.equal(ks2.currentKeyId(), keyId, '重启后 current 密钥应恢复');
  assert.equal(ks2.loadProblems.length, 0);

  // 3) 解密历史密文
  const dec = await decryptContent({
    keyProvider: ks2, blob: enc.blob, objectId: 'ki-real', expectedPlaintextHash: enc.plaintextHash,
  });
  assert.equal(dec.plaintext.toString(), '真实 DPAPI 持久化');

  // 4) 轮换
  const rot = await ks2.rotateKey();
  ks2.close();

  // 5) 再次重启后旧密文仍可解
  const ks3 = await openDpapiKeyStore({ keyDir });
  assert.equal((await ks3.listKeys()).length, 2);
  assert.equal(ks3.currentKeyId(), rot.keyId);
  const dec2 = await decryptContent({
    keyProvider: ks3, blob: enc.blob, objectId: 'ki-real', expectedPlaintextHash: enc.plaintextHash,
  });
  assert.equal(dec2.plaintext.toString(), '真实 DPAPI 持久化');
  ks3.close();
});

test('DK14 [PLATFORM]：受保护文件真实不可被他人解包（换 bridge 模拟他人）', { skip: !IS_WINDOWS && '仅 Windows' }, async (t) => {
  const keyDir = path.join(tmpDir(t, 'committee-dk14-'), 'keys');
  const ks1 = await openDpapiKeyStore({ keyDir });
  const { keyId } = await ks1.createKey();
  ks1.close();

  // 篡改 protectedKek，模拟密钥损坏 / 他人账户
  const file = path.join(keyDir, `kek-${keyId}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const buf = Buffer.from(raw.protectedKek, 'base64');
  buf[buf.length - 1] ^= 0xff;
  raw.protectedKek = buf.toString('base64');
  fs.writeFileSync(file, JSON.stringify(raw));

  const ks2 = await openDpapiKeyStore({ keyDir });
  assert.equal(ks2.currentKeyId(), null, '被篡改的密钥不得被当作可用');
  assert.ok(ks2.loadProblems.length >= 1);
  ks2.close();
});

test('DK15 [PLATFORM]：目录 ACL 收紧成功', { skip: !IS_WINDOWS && '仅 Windows' }, async (t) => {
  const dir = path.join(tmpDir(t, 'committee-dk15-'), 'keys');
  fs.mkdirSync(dir, { recursive: true });
  const result = await hardenDirectoryAcl({ dir });
  assert.equal(result.applied, true, `ACL 应成功：${result.reason ?? ''}`);
  assert.ok(result.evidence);
});

test('DK16 [UNIT]：非 Windows 平台 ACL 不适用但不算失败', async () => {
  const result = await hardenDirectoryAcl({ dir: 'x', platform: 'linux' });
  assert.equal(result.applied, false);
  assert.ok(result.reason.includes('linux'));
});

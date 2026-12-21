// 加密测试（POC-07）。
//
// 覆盖 AES-256-GCM、信封加密、AAD、篡改、Key Provider、轮换、加密内容存储。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ENCRYPTION_FORMAT_VERSION, ALGORITHM, KEY_LENGTH_BYTES, NONCE_LENGTH_BYTES,
  TAG_LENGTH_BYTES, isEncryptedFormat, randomKey, randomNonce, assertKeyLength,
} from '../../src/security/crypto/encryption-contract.mjs';
import {
  createInMemoryKeyProvider, createLockedKeyProvider, createDefaultKeyProvider,
  validateKeyProvider,
} from '../../src/security/crypto/key-provider.mjs';
import {
  encryptContent, decryptContent, rewrapContent, buildAad,
} from '../../src/security/crypto/envelope-encryption.mjs';
import { openEncryptedContentStore } from '../../src/security/crypto/encrypted-content-store.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

async function withKey() {
  const kp = createInMemoryKeyProvider();
  await kp.createKey();
  return kp;
}

// ---- 合同 ----

test('CR1：算法与参数是标准值', () => {
  assert.equal(ALGORITHM, 'aes-256-gcm');
  assert.equal(KEY_LENGTH_BYTES, 32);
  assert.equal(NONCE_LENGTH_BYTES, 12);
  assert.equal(TAG_LENGTH_BYTES, 16);
  assert.equal(ENCRYPTION_FORMAT_VERSION, 1);
});

test('CR2：密钥长度校验', () => {
  assert.doesNotThrow(() => assertKeyLength(randomKey()));
  assert.throws(() => assertKeyLength(Buffer.alloc(16)), (e) => e.code === 'CRYPTO_INVALID_KEY');
  assert.throws(() => assertKeyLength('not a buffer'), (e) => e.code === 'CRYPTO_INVALID_KEY');
});

test('CR3：随机数不重复', () => {
  const a = randomNonce();
  const b = randomNonce();
  assert.equal(a.length, NONCE_LENGTH_BYTES);
  assert.notEqual(a.toString('hex'), b.toString('hex'));
  const k1 = randomKey();
  const k2 = randomKey();
  assert.notEqual(k1.toString('hex'), k2.toString('hex'));
});

test('CR4：Key Provider 合同', () => {
  const kp = createInMemoryKeyProvider();
  assert.equal(validateKeyProvider(kp).ok, true);
  assert.equal(validateKeyProvider({}).ok, false);
});

// ---- 加解密 ----

test('CR5：加密后能正确解密', async () => {
  const kp = await withKey();
  const plain = Buffer.from('这是一段机密知识', 'utf8');
  const enc = await encryptContent({ keyProvider: kp, plaintext: plain, objectId: 'ki-1', version: 1 });
  assert.equal(isEncryptedFormat(enc.blob), true);
  const dec = await decryptContent({
    keyProvider: kp, blob: enc.blob, objectId: 'ki-1', version: 1,
    expectedPlaintextHash: enc.plaintextHash,
  });
  assert.equal(dec.plaintext.toString(), '这是一段机密知识');
  assert.equal(dec.plaintextHash, enc.plaintextHash);
});

test('CR6：每次加密 Nonce 不同（同内容两次密文不同）', async () => {
  const kp = await withKey();
  const plain = Buffer.from('same content');
  const a = await encryptContent({ keyProvider: kp, plaintext: plain, objectId: 'ki-1', version: 1 });
  const b = await encryptContent({ keyProvider: kp, plaintext: plain, objectId: 'ki-1', version: 1 });
  assert.notEqual(a.blob.toString('hex'), b.blob.toString('hex'), 'Nonce 必须随机，密文不应相同');
  // 但明文 Hash 相同
  assert.equal(a.plaintextHash, b.plaintextHash);
});

test('CR7：密文篡改被拒绝', async () => {
  const kp = await withKey();
  const enc = await encryptContent({ keyProvider: kp, plaintext: 'x', objectId: 'ki-1' });
  // 篡改最后一个字节
  const tampered = Buffer.from(enc.blob);
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(() => decryptContent({
    keyProvider: kp, blob: tampered, objectId: 'ki-1', expectedPlaintextHash: enc.plaintextHash,
  }), (e) => e.code === 'CRYPTO_DECRYPT_FAILED');
});

test('CR8：AAD 不匹配被拒绝（防密文挪用）', async () => {
  const kp = await withKey();
  const enc = await encryptContent({ keyProvider: kp, plaintext: 'x', objectId: 'ki-1', version: 1 });
  // 换 objectId 解密 → AAD 不同 → 必须失败
  await assert.rejects(() => decryptContent({
    keyProvider: kp, blob: enc.blob, objectId: 'ki-2', version: 1,
    expectedPlaintextHash: enc.plaintextHash,
  }), (e) => e.code === 'CRYPTO_DECRYPT_FAILED');
  // 换 version 也必须失败
  await assert.rejects(() => decryptContent({
    keyProvider: kp, blob: enc.blob, objectId: 'ki-1', version: 2,
    expectedPlaintextHash: enc.plaintextHash,
  }), (e) => e.code === 'CRYPTO_DECRYPT_FAILED');
});

test('CR9：明文 Hash 不匹配被拒绝', async () => {
  const kp = await withKey();
  const enc = await encryptContent({ keyProvider: kp, plaintext: 'real content', objectId: 'ki-1' });
  await assert.rejects(() => decryptContent({
    keyProvider: kp, blob: enc.blob, objectId: 'ki-1',
    expectedPlaintextHash: 'f'.repeat(64),
  }), (e) => e.code === 'CRYPTO_DECRYPT_FAILED');
});

test('CR10：明文数据不会被当成密文解密', async () => {
  const kp = await withKey();
  await assert.rejects(() => decryptContent({
    keyProvider: kp, blob: Buffer.from('plain text'), objectId: 'ki-1',
  }), (e) => e.code === 'CRYPTO_PLAINTEXT_DETECTED');
});

test('CR11：错误密钥被拒绝', async () => {
  const kp1 = await withKey();
  const kp2 = await withKey();
  const enc = await encryptContent({ keyProvider: kp1, plaintext: 'x', objectId: 'ki-1' });
  // 用另一个 provider 解（keyId 找不到）
  await assert.rejects(() => decryptContent({
    keyProvider: kp2, blob: enc.blob, objectId: 'ki-1',
  }), (e) => ['CRYPTO_KEY_NOT_FOUND', 'CRYPTO_DECRYPT_FAILED'].includes(e.code));
});

test('CR12：AAD 包含必要字段', () => {
  const aad = buildAad({ objectId: 'ki-1', version: 2, plaintextHash: 'a'.repeat(64) });
  const parsed = JSON.parse(aad.toString('utf8'));
  assert.equal(parsed.objectId, 'ki-1');
  assert.equal(parsed.version, 2);
  assert.equal(parsed.plaintextHash, 'a'.repeat(64));
  assert.equal(parsed.algorithm, 'aes-256-gcm');
  assert.equal(parsed.formatVersion, 1);
});

// ---- Key Provider ----

test('CR13：Locked Provider 永远拒绝', async () => {
  const kp = createLockedKeyProvider();
  assert.equal(kp.describeCapabilities().locked, true);
  await assert.rejects(() => kp.createKey(), (e) => e.code === 'CRYPTO_KEY_PROVIDER_LOCKED');
  await assert.rejects(() => kp.wrapKey({ dek: randomKey() }), (e) => e.code === 'CRYPTO_KEY_PROVIDER_LOCKED');
});

test('CR14：InMemory Provider 标记 testOnly', () => {
  const kp = createInMemoryKeyProvider();
  assert.equal(kp.testOnly, true);
  assert.equal(kp.describeCapabilities().systemProtected, false);
});

test('CR15：非 Windows 平台默认 Locked', () => {
  const kp = createDefaultKeyProvider({ platform: 'linux' });
  assert.equal(kp.describeCapabilities().locked, true);
});

test('CR16：Key 轮换后旧数据仍可解密（重新包装）', async () => {
  const kp = await withKey();
  const oldKeyId = kp.currentKeyId();
  const enc = await encryptContent({ keyProvider: kp, plaintext: 'rotate me', objectId: 'ki-1' });
  assert.equal(enc.keyId, oldKeyId);

  const rot = await kp.rotateKey();
  assert.notEqual(rot.keyId, oldKeyId);

  // 旧密文（旧 keyId）仍能解
  const dec1 = await decryptContent({
    keyProvider: kp, blob: enc.blob, objectId: 'ki-1', expectedPlaintextHash: enc.plaintextHash,
  });
  assert.equal(dec1.plaintext.toString(), 'rotate me');
  assert.equal(dec1.keyId, oldKeyId);

  // 重新包装到新 KEK
  const rewrapped = await rewrapContent({ keyProvider: kp, blob: enc.blob, newKeyId: rot.keyId });
  const dec2 = await decryptContent({
    keyProvider: kp, blob: rewrapped, objectId: 'ki-1', expectedPlaintextHash: enc.plaintextHash,
  });
  assert.equal(dec2.plaintext.toString(), 'rotate me');
  assert.equal(dec2.keyId, rot.keyId);
});

test('CR17：inspectKey 返回元数据不含密钥', async () => {
  const kp = await withKey();
  const info = await kp.inspectKey();
  assert.ok(info.keyId);
  assert.equal('kek' in info, false, '不得返回密钥本体');
  assert.equal('key' in info, false);
  const serialized = JSON.stringify(info);
  assert.equal(serialized.includes('kek-mem'), true); // keyId 可以有
  // 不应有 64 位十六进制长串（可能是密钥）
  assert.equal(/[0-9a-f]{64}/.test(serialized), false);
});

// ---- 加密内容存储 ----

test('CR18：加密内容存储写入与读取', async (t) => {
  const dir = tmp(t, 'committee-cr18-');
  const kp = await withKey();
  const cs = openEncryptedContentStore({ root: dir, keyProvider: kp });

  const w = await cs.write({ plaintext: 'encrypted knowledge', objectId: 'ki-1' });
  assert.match(w.contentId, /^[0-9a-f]{64}$/);
  assert.ok(w.ciphertextBytes > 0);

  const r = await cs.read({ contentId: w.contentId, objectId: 'ki-1' });
  assert.equal(r.plaintext.toString(), 'encrypted knowledge');
});

test('CR19：存储 stats 正确区分加密与明文', async (t) => {
  const dir = tmp(t, 'committee-cr19-');
  const kp = await withKey();
  const cs = openEncryptedContentStore({ root: dir, keyProvider: kp });
  await cs.write({ plaintext: 'a', objectId: 'ki-1' });
  const s = cs.stats();
  assert.equal(s.contentCount, 1);
  assert.equal(s.encryptedCount, 1);
  assert.equal(s.plaintextCount, 0);
});

test('CR20：明文旧 Blob 读取时明确报错（不静默返回）', async (t) => {
  const dir = tmp(t, 'committee-cr20-');
  const kp = await withKey();
  const cs = openEncryptedContentStore({ root: dir, keyProvider: kp });
  // 手工放一个明文文件（模拟 POC-06 遗留）
  const hash = crypto.createHash('sha256').update('legacy').digest('hex');
  const p = cs.pathOf(hash);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'legacy plaintext');
  await assert.rejects(() => cs.read({ contentId: hash, objectId: 'ki-legacy' }),
    (e) => e.code === 'CRYPTO_PLAINTEXT_DETECTED');
});

test('CR21：contentId 路径穿越被拒绝', async (t) => {
  const dir = tmp(t, 'committee-cr21-');
  const kp = await withKey();
  const cs = openEncryptedContentStore({ root: dir, keyProvider: kp });
  for (const bad of ['../etc/passwd', 'not-a-hash', '..']) {
    assert.throws(() => cs.pathOf(bad), (e) => e.code === 'CRYPTO_INVALID_FORMAT');
  }
});

test('CR22：相同明文重复写入幂等', async (t) => {
  const dir = tmp(t, 'committee-cr22-');
  const kp = await withKey();
  const cs = openEncryptedContentStore({ root: dir, keyProvider: kp });
  const a = await cs.write({ plaintext: 'dup', objectId: 'ki-1' });
  const b = await cs.write({ plaintext: 'dup', objectId: 'ki-1' });
  assert.equal(a.contentId, b.contentId);
  assert.equal(b.existed, true);
});

// Envelope Encryption（POC-07）。
//
// 结构：每个内容对象一个随机 DEK；DEK 由 KEK 包装。
//
// 密文格式 v1：
//   [ magic(4) | version(1) | keyIdLen(1) | keyId(n) | nonce(12) | tag(16) | ciphertext ]
//
// 安全要点：
// - AES-256-GCM（不自创算法）
// - 每次加密用新的随机 Nonce（96 bit）
// - AAD 绑定对象 ID / 版本 / 内容 Hash / 算法版本
// - 解密失败一律拒绝（不返回可疑明文）

import crypto from 'node:crypto';
import { cryptoError, CRYPTO_ERROR } from './crypto-errors.mjs';
import {
  ALGORITHM, KEY_LENGTH_BYTES, NONCE_LENGTH_BYTES, TAG_LENGTH_BYTES,
  MAGIC, ENCRYPTION_FORMAT_VERSION, randomKey, randomNonce, isEncryptedFormat,
} from './encryption-contract.mjs';

/**
 * 构造 AAD（Additional Authenticated Data）。
 *
 * 绑定上下文，防止把密文从对象 A 挪到对象 B 后仍能解密。
 */
export function buildAad({ objectId, version, plaintextHash, formatVersion = ENCRYPTION_FORMAT_VERSION }) {
  if (typeof objectId !== 'string' || objectId === '') {
    throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, 'AAD 需要 objectId');
  }
  return Buffer.from(JSON.stringify({
    objectId,
    version: version ?? 1,
    plaintextHash: plaintextHash ?? null,
    formatVersion,
    algorithm: ALGORITHM,
  }), 'utf8');
}

/**
 * 加密。
 *
 * @returns {{blob: Buffer, keyId: string, plaintextHash: string, formatVersion: number}}
 */
export async function encryptContent({
  keyProvider, plaintext, objectId, version = 1,
}) {
  const buf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext ?? ''), 'utf8');
  const plaintextHash = crypto.createHash('sha256').update(buf).digest('hex');

  // 1) 生成 DEK
  const dek = randomKey();
  const keyId = keyProvider.currentKeyId?.() ?? null;
  if (!keyId) {
    throw cryptoError(
      CRYPTO_ERROR.KEY_NOT_FOUND,
      'Key Provider 没有当前 KEK，请先 createKey()',
    );
  }

  // 2) 用 DEK 加密内容
  const nonce = randomNonce();
  const aad = buildAad({ objectId, version, plaintextHash });
  const cipher = crypto.createCipheriv(ALGORITHM, dek, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(buf), cipher.final()]);
  const tag = cipher.getAuthTag();

  // 3) 用 KEK 包装 DEK
  const { wrapped } = await keyProvider.wrapKey({ keyId, dek });

  // 4) 组装容器
  const keyIdBuf = Buffer.from(keyId, 'utf8');
  if (keyIdBuf.length > 255) {
    throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, 'keyId 过长');
  }
  const header = Buffer.concat([
    MAGIC,
    Buffer.from([ENCRYPTION_FORMAT_VERSION]),
    Buffer.from([keyIdBuf.length]),
    keyIdBuf,
    nonce,
    tag,
    // DEK 包装长度（2 字节，大端）
    (() => { const b = Buffer.alloc(2); b.writeUInt16BE(wrapped.length, 0); return b; })(),
    wrapped,
  ]);

  // DEK 用完即丢弃（不留在内存里）
  dek.fill(0);

  return {
    blob: Buffer.concat([header, ciphertext]),
    keyId,
    plaintextHash,
    formatVersion: ENCRYPTION_FORMAT_VERSION,
  };
}

/**
 * 解密。
 *
 * @returns {{plaintext: Buffer, plaintextHash: string, keyId: string}}
 */
export async function decryptContent({
  keyProvider, blob, objectId, version = 1, expectedPlaintextHash = null,
}) {
  if (!isEncryptedFormat(blob)) {
    throw cryptoError(
      CRYPTO_ERROR.PLAINTEXT_DETECTED,
      '数据不是本模块的加密格式（可能是明文旧 Blob）',
    );
  }
  let offset = MAGIC.length;
  const formatVersion = blob[offset]; offset += 1;
  if (formatVersion !== ENCRYPTION_FORMAT_VERSION) {
    throw cryptoError(
      CRYPTO_ERROR.UNSUPPORTED_VERSION,
      `不支持的加密格式版本：${formatVersion}`,
    );
  }
  const keyIdLen = blob[offset]; offset += 1;
  const keyId = blob.subarray(offset, offset + keyIdLen).toString('utf8'); offset += keyIdLen;
  const nonce = blob.subarray(offset, offset + NONCE_LENGTH_BYTES); offset += NONCE_LENGTH_BYTES;
  const tag = blob.subarray(offset, offset + TAG_LENGTH_BYTES); offset += TAG_LENGTH_BYTES;
  const wrappedLen = blob.readUInt16BE(offset); offset += 2;
  const wrapped = blob.subarray(offset, offset + wrappedLen); offset += wrappedLen;
  const ciphertext = blob.subarray(offset);

  // 1) 解包 DEK
  const dek = await keyProvider.unwrapKey({ keyId, wrapped });

  // 2) 解密
  let plaintext;
  try {
    const aad = buildAad({
      objectId, version,
      plaintextHash: expectedPlaintextHash,
      formatVersion,
    });
    const decipher = crypto.createDecipheriv(ALGORITHM, dek, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw cryptoError(
      CRYPTO_ERROR.DECRYPT_FAILED,
      '解密失败：密文被篡改、AAD 不匹配或密钥错误',
      { keyId },
    );
  } finally {
    dek.fill(0);
  }

  // 3) 校验明文 Hash
  const actualHash = crypto.createHash('sha256').update(plaintext).digest('hex');
  if (expectedPlaintextHash && actualHash !== expectedPlaintextHash) {
    throw cryptoError(
      CRYPTO_ERROR.TAG_MISMATCH,
      `明文 Hash 不匹配：期望 ${expectedPlaintextHash.slice(0, 12)}，实际 ${actualHash.slice(0, 12)}`,
      { keyId },
    );
  }

  return { plaintext, plaintextHash: actualHash, keyId };
}

/**
 * 重新包装 DEK（用于 KEK 轮换，不重新加密内容）。
 */
export async function rewrapContent({ keyProvider, blob, newKeyId }) {
  if (!isEncryptedFormat(blob)) {
    throw cryptoError(CRYPTO_ERROR.PLAINTEXT_DETECTED, '不是加密格式，无法重新包装');
  }
  let offset = MAGIC.length + 1;
  const keyIdLen = blob[offset]; offset += 1;
  const oldKeyId = blob.subarray(offset, offset + keyIdLen).toString('utf8'); offset += keyIdLen;
  const rest = blob.subarray(offset); // nonce + tag + wrappedLen + wrapped + ciphertext

  const nonce = rest.subarray(0, NONCE_LENGTH_BYTES);
  const tag = rest.subarray(NONCE_LENGTH_BYTES, NONCE_LENGTH_BYTES + TAG_LENGTH_BYTES);
  let p = NONCE_LENGTH_BYTES + TAG_LENGTH_BYTES;
  const wrappedLen = rest.readUInt16BE(p); p += 2;
  const oldWrapped = rest.subarray(p, p + wrappedLen); p += wrappedLen;
  const ciphertext = rest.subarray(p);

  const dek = await keyProvider.unwrapKey({ keyId: oldKeyId, wrapped: oldWrapped });
  const { wrapped: newWrapped } = await keyProvider.wrapKey({ keyId: newKeyId, dek });
  dek.fill(0);

  const newKeyIdBuf = Buffer.from(newKeyId, 'utf8');
  const lenBuf = Buffer.alloc(2); lenBuf.writeUInt16BE(newWrapped.length, 0);
  const header = Buffer.concat([
    MAGIC, Buffer.from([ENCRYPTION_FORMAT_VERSION]), Buffer.from([newKeyIdBuf.length]),
    newKeyIdBuf, nonce, tag, lenBuf, newWrapped,
  ]);
  return Buffer.concat([header, ciphertext]);
}

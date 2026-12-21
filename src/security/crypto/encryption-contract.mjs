// 加密合同（POC-07）。
//
// 明确边界：AES-256-GCM 加密 Blob 不等于「整个 SQLite 已加密」。
// 本模块只负责内容对象的信封加密。

import crypto from 'node:crypto';
import { cryptoError, CRYPTO_ERROR } from './crypto-errors.mjs';

/** 加密格式版本。 */
export const ENCRYPTION_FORMAT_VERSION = 1;

/** 算法标识（不自创算法）。 */
export const ALGORITHM = 'aes-256-gcm';

/** 参数（AES-256-GCM 标准值）。 */
export const KEY_LENGTH_BYTES = 32;   // 256 bit
export const NONCE_LENGTH_BYTES = 12; // 96 bit
export const TAG_LENGTH_BYTES = 16;   // 128 bit

/** 密文容器 magic。 */
export const MAGIC = Buffer.from('CMTE', 'ascii');

export function assertKeyLength(key, { label = 'key' } = {}) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_LENGTH_BYTES) {
    throw cryptoError(
      CRYPTO_ERROR.INVALID_KEY,
      `${label} 必须是 ${KEY_LENGTH_BYTES} 字节 Buffer`,
      { label, actual: Buffer.isBuffer(key) ? key.length : typeof key },
    );
  }
  return key;
}

export function randomKey() { return crypto.randomBytes(KEY_LENGTH_BYTES); }
export function randomNonce() { return crypto.randomBytes(NONCE_LENGTH_BYTES); }

/**
 * 判断一段数据是否为本模块的密文格式。
 *
 * 用于区分明文旧 Blob 与加密新 Blob（不做自动覆盖）。
 */
export function isEncryptedFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < MAGIC.length + 1 + 1) return false;
  return buf.subarray(0, MAGIC.length).equals(MAGIC);
}

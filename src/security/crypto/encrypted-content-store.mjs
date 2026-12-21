// 加密内容存储（POC-07）。
//
// 在 POC-06 的 content-store 之上加一层信封加密。
// 旧明文 Blob 不自动覆盖：读的时候能识别并明确报错，由调用方决定是否迁移。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cryptoError, CRYPTO_ERROR } from './crypto-errors.mjs';
import { isEncryptedFormat } from './encryption-contract.mjs';
import { encryptContent, decryptContent } from './envelope-encryption.mjs';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * 打开加密内容存储。
 *
 * @param {object} options
 * @param {string} options.root 存储根目录
 * @param {object} options.keyProvider
 */
export function openEncryptedContentStore({ root, keyProvider }) {
  const contentDir = path.join(root, 'encrypted');
  const tempDir = path.join(root, 'enc-temp');
  fs.mkdirSync(contentDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });

  function pathOf(contentId) {
    if (typeof contentId !== 'string' || !SHA256_PATTERN.test(contentId)) {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, `contentId 必须是 SHA-256：${String(contentId).slice(0, 40)}`);
    }
    const bucket = contentId.slice(0, 2);
    const target = path.join(contentDir, bucket, contentId);
    const resolved = path.resolve(target);
    if (!resolved.startsWith(path.resolve(contentDir) + path.sep)) {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, 'contentId 路径越界');
    }
    return target;
  }

  /**
   * 写入加密内容。
   *
   * @returns {{contentId, keyId, plaintextHash, ciphertextBytes}}
   */
  async function write({ plaintext, objectId, version = 1 }) {
    const buf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext ?? ''), 'utf8');
    const plaintextHash = crypto.createHash('sha256').update(buf).digest('hex');
    // contentId 用明文 Hash：便于去重与校验，且不泄漏内容
    const contentId = plaintextHash;

    const target = pathOf(contentId);
    fs.mkdirSync(path.dirname(target), { recursive: true });

    if (fs.existsSync(target)) {
      return { contentId, keyId: null, plaintextHash, ciphertextBytes: fs.statSync(target).size, existed: true };
    }

    const enc = await encryptContent({ keyProvider, plaintext: buf, objectId, version });
    const tmp = path.join(tempDir, `${contentId}.tmp-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(tmp, enc.blob, { flag: 'wx' });
    try {
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, `加密内容落盘失败：${error?.message ?? error}`);
    }
    return {
      contentId, keyId: enc.keyId, plaintextHash, ciphertextBytes: enc.blob.length, existed: false,
    };
  }

  /**
   * 读取并解密。
   *
   * 明文旧 Blob 会抛 CRYPTO_PLAINTEXT_DETECTED，不会静默返回。
   */
  async function read({ contentId, objectId, version = 1, expectedPlaintextHash = null }) {
    const target = pathOf(contentId);
    if (!fs.existsSync(target)) {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, `加密内容不存在：${contentId}`);
    }
    const blob = fs.readFileSync(target);
    if (!isEncryptedFormat(blob)) {
      throw cryptoError(
        CRYPTO_ERROR.PLAINTEXT_DETECTED,
        `内容 ${contentId} 是明文格式（POC-06 遗留），需要显式迁移后才能加密读取`,
        { contentId },
      );
    }
    const dec = await decryptContent({
      keyProvider, blob, objectId, version,
      expectedPlaintextHash: expectedPlaintextHash ?? contentId,
    });
    return { plaintext: dec.plaintext, plaintextHash: dec.plaintextHash, keyId: dec.keyId };
  }

  function exists(contentId) {
    try { return fs.existsSync(pathOf(contentId)); } catch { return false; }
  }

  function stats() {
    let count = 0;
    let bytes = 0;
    let encryptedCount = 0;
    let plaintextCount = 0;
    if (fs.existsSync(contentDir)) {
      for (const bucket of fs.readdirSync(contentDir)) {
        const bucketDir = path.join(contentDir, bucket);
        if (!fs.statSync(bucketDir).isDirectory()) continue;
        for (const file of fs.readdirSync(bucketDir)) {
          if (!SHA256_PATTERN.test(file)) continue;
          count += 1;
          const p = path.join(bucketDir, file);
          bytes += fs.statSync(p).size;
          // 需要读够 magic(4)+version(1)+keyIdLen(1) 才能判断格式
          const fd = fs.openSync(p, 'r');
          const head = Buffer.alloc(6);
          try { fs.readSync(fd, head, 0, 6, 0); } finally { fs.closeSync(fd); }
          if (isEncryptedFormat(head)) encryptedCount += 1;
          else plaintextCount += 1;
        }
      }
    }
    return { contentCount: count, totalBytes: bytes, encryptedCount, plaintextCount };
  }

  return Object.freeze({ root, contentDir, write, read, exists, stats, pathOf });
}

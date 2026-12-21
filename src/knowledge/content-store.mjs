// Content Store：内容寻址 Blob 存储（POC-06）。
//
// 结构：
//   <root>/content/sha256/ab/<sha256>     （按前两字节分桶）
//   <root>/temp/                          （临时写入区）
//
// 安全要求：
// - 只用 SHA-256 作为文件名，不接受任意路径。
// - 临时文件后原子 rename。
// - 读取时校验 Hash。
// - 限制大小。
// - 拒绝 HTML/SVG/脚本/可执行。
// - 不执行任何内容。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { knowledgeError, KNOWLEDGE_ERROR } from './knowledge-errors.mjs';
import {
  ALLOWED_CONTENT_TYPES, FORBIDDEN_CONTENT_TYPES,
  TEXT_CONTENT_TYPES, MAX_TEXT_BYTES, MAX_ATTACHMENT_BYTES,
} from './knowledge-schema.mjs';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 校验 MIME 是否允许。 */
export function assertAllowedContentType(contentType) {
  if (typeof contentType !== 'string' || contentType === '') {
    throw knowledgeError(KNOWLEDGE_ERROR.INVALID_CONTENT_TYPE, 'contentType 必须是非空字符串');
  }
  // 去掉 charset 等参数
  const base = contentType.split(';')[0].trim().toLowerCase();
  if (FORBIDDEN_CONTENT_TYPES.includes(base)) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.INVALID_CONTENT_TYPE,
      `明确拒绝的内容类型：${base}（HTML/SVG/脚本/可执行不允许作为知识内容）`,
      { contentType: base },
    );
  }
  if (!ALLOWED_CONTENT_TYPES.includes(base)) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.INVALID_CONTENT_TYPE,
      `不支持的内容类型：${base}（允许：${ALLOWED_CONTENT_TYPES.join(', ')}）`,
      { contentType: base, allowed: ALLOWED_CONTENT_TYPES },
    );
  }
  return base;
}

/** 校验内容大小。 */
export function assertContentSize(buf, contentType) {
  const base = contentType.split(';')[0].trim().toLowerCase();
  const isText = TEXT_CONTENT_TYPES.includes(base);
  const limit = isText ? MAX_TEXT_BYTES : MAX_ATTACHMENT_BYTES;
  if (buf.length > limit) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.CONTENT_TOO_LARGE,
      `内容超过上限：${buf.length} > ${limit}（${isText ? '文本' : '附件'}）`,
      { bytes: buf.length, limit, contentType: base },
    );
  }
  return buf.length;
}

/**
 * 打开 Content Store。
 *
 * @param {object} options
 * @param {string} options.root 存储根目录
 */
export function openContentStore({ root }) {
  if (typeof root !== 'string' || root === '') {
    throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, 'Content Store 根目录不能为空');
  }
  const contentDir = path.join(root, 'content', 'sha256');
  const tempDir = path.join(root, 'temp');
  fs.mkdirSync(contentDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });

  /** 由 hash 解析路径。拒绝任何非 SHA-256 输入。 */
  function pathOf(hash) {
    if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.BLOB_PATH_INVALID,
        `Blob 标识必须是 64 位小写十六进制 SHA-256：${String(hash).slice(0, 40)}`,
      );
    }
    const bucket = hash.slice(0, 2);
    const target = path.join(contentDir, bucket, hash);
    // 双保险：解析后必须仍在 contentDir 内
    const resolved = path.resolve(target);
    if (!resolved.startsWith(path.resolve(contentDir) + path.sep)) {
      throw knowledgeError(KNOWLEDGE_ERROR.BLOB_PATH_INVALID, 'Blob 路径越界');
    }
    return target;
  }

  /**
   * 写入内容。返回 { hash, size }。
   * 相同内容重复写入是幂等的（内容寻址）。
   */
  function write(content, contentType) {
    const base = assertAllowedContentType(contentType);
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
    assertContentSize(buf, base);

    const hash = sha256(buf);
    const target = pathOf(hash);
    fs.mkdirSync(path.dirname(target), { recursive: true });

    if (fs.existsSync(target)) {
      // 已存在：校验内容一致后直接返回（内容寻址天然幂等）
      const existing = fs.readFileSync(target);
      if (sha256(existing) !== hash) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.BLOB_HASH_MISMATCH,
          `已有 Blob 内容与 Hash 不符：${hash}`,
          { hash },
        );
      }
      return { hash, size: buf.length, existed: true };
    }

    // 临时文件 → 原子 rename
    const tmp = path.join(tempDir, `${hash}.tmp-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(tmp, buf, { flag: 'wx' });
    try {
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      throw knowledgeError(
        KNOWLEDGE_ERROR.INVALID_INPUT,
        `Blob 落盘失败：${error?.message ?? error}`,
        { hash },
      );
    }
    return { hash, size: buf.length, existed: false };
  }

  /** 读取并校验 Hash。 */
  function read(hash) {
    const target = pathOf(hash);
    if (!fs.existsSync(target)) {
      throw knowledgeError(KNOWLEDGE_ERROR.BLOB_MISSING, `Blob 不存在：${hash}`, { hash });
    }
    const buf = fs.readFileSync(target);
    const actual = sha256(buf);
    if (actual !== hash) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.BLOB_HASH_MISMATCH,
        `Blob 内容被篡改：期望 ${hash.slice(0, 12)}，实际 ${actual.slice(0, 12)}`,
        { hash, actual },
      );
    }
    return buf;
  }

  function exists(hash) {
    try {
      return fs.existsSync(pathOf(hash));
    } catch {
      return false;
    }
  }

  /** 列出所有已存在的 Blob Hash（用于完整性检查与备份清单）。 */
  function listAllHashes() {
    const out = [];
    if (!fs.existsSync(contentDir)) return out;
    for (const bucket of fs.readdirSync(contentDir)) {
      const bucketDir = path.join(contentDir, bucket);
      if (!fs.statSync(bucketDir).isDirectory()) continue;
      for (const file of fs.readdirSync(bucketDir)) {
        if (SHA256_PATTERN.test(file)) out.push(file);
      }
    }
    return out.sort();
  }

  /** 统计信息。 */
  function stats() {
    const hashes = listAllHashes();
    let totalBytes = 0;
    for (const h of hashes) {
      try { totalBytes += fs.statSync(pathOf(h)).size; } catch { /* 忽略 */ }
    }
    return { blobCount: hashes.length, totalBytes };
  }

  return Object.freeze({
    root, contentDir, tempDir,
    write, read, exists, listAllHashes, stats, pathOf,
  });
}

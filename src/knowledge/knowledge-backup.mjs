// Knowledge 备份与恢复（POC-06）。
//
// 备份必须同时包含 DB 与 Blob——只备份数据库会留下无法读取的引用。
//
// 恢复流程：先到临时目录验证，通过后才算成功；失败不覆盖当前数据。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { knowledgeError, KNOWLEDGE_ERROR } from './knowledge-errors.mjs';
import { KNOWLEDGE_DB_SCHEMA_VERSION } from './knowledge-schema.mjs';

export const BACKUP_MANIFEST_VERSION = 1;

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 创建备份。
 *
 * 结构：
 *   <targetDir>/knowledge.db
 *   <targetDir>/content/sha256/ab/<hash>...
 *   <targetDir>/manifest.json
 */
export async function createBackup({ store, contentStore, targetDir }) {
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.INVALID_INPUT,
      `备份目标目录非空，拒绝覆盖：${targetDir}`,
    );
  }
  fs.mkdirSync(targetDir, { recursive: true });

  // 1) DB
  const dbTarget = path.join(targetDir, 'knowledge.db');
  await store.backupTo(dbTarget);

  // 2) Blob（只复制被引用的，保持内容寻址结构）
  const hashes = contentStore.listAllHashes();
  const contentRoot = path.join(targetDir, 'content', 'sha256');
  const blobs = [];
  for (const hash of hashes) {
    const bucket = hash.slice(0, 2);
    const dir = path.join(contentRoot, bucket);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, hash);
    const buf = contentStore.read(hash);
    fs.writeFileSync(target, buf, { flag: 'wx' });
    blobs.push({ hash, size: buf.length });
  }

  // 3) Manifest
  const manifest = {
    manifestVersion: BACKUP_MANIFEST_VERSION,
    createdAt: new Date().toISOString(),
    knowledgeDbSchemaVersion: KNOWLEDGE_DB_SCHEMA_VERSION,
    db: { file: 'knowledge.db', sha256: sha256File(dbTarget), size: fs.statSync(dbTarget).size },
    blobs,
    stats: {
      blobCount: blobs.length,
      totalBlobBytes: blobs.reduce((s, b) => s + b.size, 0),
    },
  };
  fs.writeFileSync(
    path.join(targetDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  return { targetDir, manifest };
}

/**
 * 验证备份（不恢复）。
 *
 * 校验：manifest 存在且合法、DB Hash 一致、每个 Blob Hash 一致。
 */
export function verifyBackup({ backupDir }) {
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw knowledgeError(KNOWLEDGE_ERROR.BACKUP_MANIFEST_INVALID, `缺少 manifest：${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.BACKUP_MANIFEST_INVALID,
      `manifest 无法解析：${error?.message ?? error}`,
    );
  }
  if (manifest.manifestVersion !== BACKUP_MANIFEST_VERSION) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.BACKUP_MANIFEST_INVALID,
      `manifest 版本不匹配：${manifest.manifestVersion}`,
    );
  }
  if (manifest.knowledgeDbSchemaVersion > KNOWLEDGE_DB_SCHEMA_VERSION) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.RESTORE_VERIFY_FAILED,
      `备份的 DB 版本 ${manifest.knowledgeDbSchemaVersion} 高于本程序支持的 ${KNOWLEDGE_DB_SCHEMA_VERSION}`,
    );
  }

  // DB Hash
  const dbPath = path.join(backupDir, manifest.db.file);
  if (!fs.existsSync(dbPath)) {
    throw knowledgeError(KNOWLEDGE_ERROR.RESTORE_VERIFY_FAILED, `备份缺少 DB 文件：${dbPath}`);
  }
  const dbHash = sha256File(dbPath);
  if (dbHash !== manifest.db.sha256) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.RESTORE_VERIFY_FAILED,
      `备份 DB Hash 不匹配：期望 ${manifest.db.sha256.slice(0, 12)}，实际 ${dbHash.slice(0, 12)}`,
    );
  }

  // Blob Hash
  const badBlobs = [];
  for (const blob of manifest.blobs) {
    const p = path.join(backupDir, 'content', 'sha256', blob.hash.slice(0, 2), blob.hash);
    if (!fs.existsSync(p)) { badBlobs.push({ hash: blob.hash, reason: 'missing' }); continue; }
    const actual = sha256File(p);
    if (actual !== blob.hash) badBlobs.push({ hash: blob.hash, reason: 'hash_mismatch', actual });
  }
  if (badBlobs.length > 0) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.RESTORE_VERIFY_FAILED,
      `备份有 ${badBlobs.length} 个 Blob 校验失败`,
      { badBlobs },
    );
  }

  return { ok: true, manifest, dbPath, blobCount: manifest.blobs.length };
}

/**
 * 恢复到目标目录（先验证，再复制）。
 *
 * 不覆盖已有数据：目标目录必须为空或不存在。
 */
export function restoreBackup({ backupDir, targetDir }) {
  const verified = verifyBackup({ backupDir });

  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.INVALID_INPUT,
      `恢复目标目录非空，拒绝覆盖：${targetDir}`,
    );
  }
  fs.mkdirSync(targetDir, { recursive: true });

  // DB
  fs.copyFileSync(verified.dbPath, path.join(targetDir, 'knowledge.db'));

  // Blob
  const contentRoot = path.join(targetDir, 'content', 'sha256');
  for (const blob of verified.manifest.blobs) {
    const bucket = blob.hash.slice(0, 2);
    const dir = path.join(contentRoot, bucket);
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(backupDir, 'content', 'sha256', bucket, blob.hash);
    fs.copyFileSync(src, path.join(dir, blob.hash));
  }
  fs.mkdirSync(path.join(targetDir, 'temp'), { recursive: true });

  return {
    targetDir,
    dbPath: path.join(targetDir, 'knowledge.db'),
    blobCount: verified.manifest.blobs.length,
    manifest: verified.manifest,
  };
}

/**
 * 检测孤儿 Blob（存在于磁盘但未被任何版本引用）。
 *
 * 不自动删除——只报告，交由人工判断。
 */
export function findOrphanBlobs({ store, contentStore }) {
  const referenced = new Set();
  for (const item of store.listItems()) {
    for (const v of store.listVersions(item.itemId)) {
      referenced.add(v.contentHash ?? v.content_hash);
    }
  }
  const orphans = contentStore.listAllHashes().filter((h) => !referenced.has(h));
  return { orphans, referencedCount: referenced.size };
}

/**
 * 检测缺失 Blob（版本引用了但磁盘上没有）。
 */
export function findMissingBlobs({ store, contentStore }) {
  const missing = [];
  for (const item of store.listItems()) {
    for (const v of store.listVersions(item.itemId)) {
      const h = v.contentHash ?? v.content_hash;
      if (!contentStore.exists(h)) {
        missing.push({ itemId: item.itemId, version: v.version, hash: h });
      }
    }
  }
  return { missing };
}

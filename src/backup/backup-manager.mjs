// 统一备份协调器（POC-08）。
//
// 覆盖全部 Store：org / journal / runtime / knowledge / auth + Blob + Artifact。
//
// 一致性策略（为什么不能直接复制文件）：
//   1. SQLite 用 WAL，主文件不含最新提交；直接复制会丢数据或读到撕裂页。
//   2. 各 Store 之间存在引用（Run→Artifact、Knowledge→Blob、Decision→Mandate）。
//      若在备份过程中有写入，跨 Store 引用会不一致。
//
// 做法：
//   1. 进入 quiesce（阻止新写入进入）
//   2. 等待正在执行的写事务结束
//   3. 用 SQLite 在线备份 API 逐个快照（每库一个事务快照，WAL 安全）
//   4. 复制 Blob / Artifact（内容寻址，按 hash 校验）
//   5. 生成 Manifest（含每库 revision 与文件 hash）
//   6. 用 DPAPI 保护的 HMAC 密钥签名 Manifest
//   7. 释放 quiesce
//
// 边界（必须诚实）：
// - quiesce 是本进程内的协作锁，不阻止**其他进程**写入。
//   单机单 Writer（ADR-IMPL-001）是前提；多进程并发写不在防护范围。
// - 备份默认加密（数据库快照用 AES-256-GCM 信封加密）。
// - HMAC 密钥受 DPAPI 保护，换 Windows 用户后无法验证签名。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { cryptoError, CRYPTO_ERROR } from '../security/crypto/crypto-errors.mjs';
import { encryptContent, decryptContent } from '../security/crypto/envelope-encryption.mjs';

/** 备份格式版本。 */
export const BACKUP_MANIFEST_VERSION = 1;

/** 备份错误。 */
export class BackupError extends Error {
  constructor(message, { code = 'BACKUP_ERROR', details = null } = {}) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
    this.details = details;
  }
}

export const BACKUP_ERROR = Object.freeze({
  INVALID_INPUT: 'BACKUP_INVALID_INPUT',
  QUIESCE_FAILED: 'BACKUP_QUIESCE_FAILED',
  STORE_SNAPSHOT_FAILED: 'BACKUP_STORE_SNAPSHOT_FAILED',
  MANIFEST_INVALID: 'BACKUP_MANIFEST_INVALID',
  MANIFEST_TAMPERED: 'BACKUP_MANIFEST_TAMPERED',
  FILE_MISSING: 'BACKUP_FILE_MISSING',
  HASH_MISMATCH: 'BACKUP_HASH_MISMATCH',
  HMAC_MISSING: 'BACKUP_HMAC_MISSING',
  HMAC_INVALID: 'BACKUP_HMAC_INVALID',
  DECRYPT_FAILED: 'BACKUP_DECRYPT_FAILED',
  TARGET_NOT_EMPTY: 'BACKUP_TARGET_NOT_EMPTY',
  RESTORE_STAGING_FAILED: 'BACKUP_RESTORE_STAGING_FAILED',
  REFERENCE_BROKEN: 'BACKUP_REFERENCE_BROKEN',
  SCHEMA_MISMATCH: 'BACKUP_SCHEMA_MISMATCH',
});

function backupError(code, message, details = null) {
  return new BackupError(message, { code, details });
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let bytes;
    do {
      bytes = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytes > 0) hash.update(buf.subarray(0, bytes));
    } while (bytes > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 创建 Quiesce 协调器。
 *
 * 语义：acquire() 后新写入被拒绝；release() 后恢复。
 * 必须配合各 Store 的写入路径使用（调用方检查 isQuiesced）。
 */
export function createQuiesceCoordinator({ now = () => Date.now() } = {}) {
  let quiesced = false;
  let acquiredAt = null;
  let inFlight = 0;
  let waiters = [];

  return {
    isQuiesced: () => quiesced,

    acquire() {
      if (quiesced) {
        throw backupError(BACKUP_ERROR.QUIESCE_FAILED, '已有备份在进行中');
      }
      quiesced = true;
      acquiredAt = now();
      return { acquiredAt };
    },

    release() {
      quiesced = false;
      acquiredAt = null;
      const w = waiters;
      waiters = [];
      for (const resolve of w) resolve();
    },

    /** 写操作进入前调用。quiesce 期间抛错。 */
    enterWrite() {
      if (quiesced) {
        throw backupError(
          BACKUP_ERROR.QUIESCE_FAILED,
          '系统正在备份，写操作已暂停',
        );
      }
      inFlight += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight -= 1;
        if (inFlight === 0 && waiters.length > 0) {
          const w = waiters;
          waiters = [];
          for (const resolve of w) resolve();
        }
      };
    },

    /**
     * 等待所有在途写操作结束。
     *
     * 注意：acquire() 之后 enterWrite() 会拒绝**新**写入，但 acquire 之前
     * 已经进入的写在途计数仍然存在——drain 等的就是它们。
     */
    async drain({ timeoutMs = 30000 } = {}) {
      if (inFlight === 0) return { drained: true, waitedMs: 0 };
      const start = now();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onDrained);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(backupError(
            BACKUP_ERROR.QUIESCE_FAILED,
            `等待在途写操作超时（${inFlight} 个未完成）`,
          ));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        function onDrained() { clearTimeout(timer); resolve(); }
        waiters.push(onDrained);
      });
      return { drained: true, waitedMs: now() - start };
    },

    stats: () => ({ quiesced, inFlight, acquiredAt }),
  };
}

/**
 * 创建统一备份管理器。
 *
 * @param {object} options
 * @param {object} options.stores 各 Store 适配器（需有 backupTo / readRevision）
 * @param {object} [options.blobRoots] Blob/Artifact 根目录列表
 * @param {object} [options.keyProvider] 用于加密数据库快照
 * @param {object} [options.hmacProvider] 用于签名 Manifest
 * @param {function} [options.now]
 */
export function createBackupManager({
  stores = {}, blobRoots = [], keyProvider = null, hmacProvider = null,
  quiesce = null, now = () => Date.now(), appVersion = '0.8.0',
} = {}) {
  const coordinator = quiesce ?? createQuiesceCoordinator({ now });

  /**
   * 备份。
   *
   * @param {object} options
   * @param {string} options.targetDir
   * @param {boolean} [options.encrypt=true]
   */
  async function backup({ targetDir, encrypt = true, label = '' } = {}) {
    if (typeof targetDir !== 'string' || targetDir === '') {
      throw backupError(BACKUP_ERROR.INVALID_INPUT, 'targetDir 必填');
    }
    if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
      throw backupError(
        BACKUP_ERROR.TARGET_NOT_EMPTY,
        `备份目标目录非空：${targetDir}`,
      );
    }
    if (encrypt && !keyProvider) {
      throw backupError(
        BACKUP_ERROR.INVALID_INPUT,
        '加密备份需要 keyProvider',
      );
    }

    const backupId = `bkp-${now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const root = path.join(targetDir, backupId);
    const dbDir = path.join(root, 'databases');
    const blobDir = path.join(root, 'blobs');
    fs.mkdirSync(dbDir, { recursive: true });
    fs.mkdirSync(blobDir, { recursive: true });

    // 1) quiesce
    const acquired = coordinator.acquire();
    const files = [];
    const storeInfo = {};
    let released = false;

    try {
      // 2) 等待在途写
      const drainResult = await coordinator.drain();

      // 3) 逐库快照（SQLite 在线备份 API，WAL 安全）
      for (const [name, store] of Object.entries(stores)) {
        if (!store || typeof store.backupTo !== 'function') continue;
        const rawFile = path.join(dbDir, `${name}.db`);
        try {
          await store.backupTo(rawFile);
        } catch (error) {
          throw backupError(
            BACKUP_ERROR.STORE_SNAPSHOT_FAILED,
            `Store ${name} 快照失败：${error?.message ?? error}`,
            { store: name },
          );
        }

        const revision = typeof store.readRevision === 'function'
          ? Number(store.readRevision() ?? 0)
          : null;

        let finalFile = rawFile;
        let encryption = { encrypted: false, keyId: null };

        if (encrypt) {
          // 4) 加密快照
          const plaintext = fs.readFileSync(rawFile);
          const enc = await encryptContent({
            keyProvider, plaintext, objectId: `backup:${backupId}:${name}`, version: 1,
          });
          const encFile = `${rawFile}.enc`;
          fs.writeFileSync(encFile, enc.blob);
          fs.unlinkSync(rawFile);
          finalFile = encFile;
          encryption = { encrypted: true, keyId: enc.keyId, plaintextHash: enc.plaintextHash };
        }

        files.push({
          kind: 'database',
          store: name,
          relativePath: path.relative(root, finalFile),
          size: fs.statSync(finalFile).size,
          sha256: sha256File(finalFile),
          ...encryption,
        });
        storeInfo[name] = {
          revision,
          dbSchemaVersion: store.dbSchemaVersion ?? null,
          encryption,
        };
      }

      // 5) 复制 Blob / Artifact（内容寻址，逐文件校验）
      for (const { name, rootDir } of blobRoots) {
        if (!rootDir || !fs.existsSync(rootDir)) {
          storeInfo[name] = { revision: null, fileCount: 0, note: '目录不存在' };
          continue;
        }
        const destRoot = path.join(blobDir, name);
        let count = 0;
        let bytes = 0;
        const walk = (dir, relBase) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            const rel = relBase ? path.join(relBase, entry.name) : entry.name;
            if (entry.isDirectory()) { walk(full, rel); continue; }
            if (!entry.isFile()) continue;
            const dest = path.join(destRoot, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(full, dest);
            const size = fs.statSync(dest).size;
            const sha = sha256File(dest);
            files.push({
              kind: 'blob',
              store: name,
              relativePath: path.relative(root, dest),
              size,
              sha256: sha,
              encrypted: false,
              keyId: null,
            });
            count += 1;
            bytes += size;
          }
        };
        walk(rootDir, '');
        storeInfo[name] = { revision: null, fileCount: count, bytes };
      }

      // 6) Manifest
      const manifest = {
        manifestVersion: BACKUP_MANIFEST_VERSION,
        backupId,
        createdAt: new Date(now()).toISOString(),
        applicationVersion: appVersion,
        label: String(label).slice(0, 200),
        encrypted: Boolean(encrypt),
        quiesce: { acquiredAtMs: acquired.acquiredAt, drainWaitedMs: drainResult.waitedMs },
        stores: storeInfo,
        files: files.slice().sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
        totals: {
          fileCount: files.length,
          bytes: files.reduce((n, f) => n + f.size, 0),
        },
      };

      // 7) HMAC 签名（如果配置了签名密钥）
      let hmac = null;
      if (hmacProvider && typeof hmacProvider.sign === 'function') {
        const canonical = canonicalJson(manifest);
        hmac = await hmacProvider.sign(canonical);
        manifest.hmac = { algorithm: hmac.algorithm, keyId: hmac.keyId, value: hmac.value };
      }

      const manifestFile = path.join(root, 'manifest.json');
      fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

      return {
        backupId,
        root,
        manifestFile,
        manifest,
        signed: hmac !== null,
      };
    } finally {
      if (!released) coordinator.release();
    }
  }

  /**
   * Restore Staging：把备份恢复到独立临时目录并全面校验。
   *
   * **不覆盖任何现有数据。**
   */
  async function restoreStaging({ backupRoot, stagingDir, verifyHmac = true } = {}) {
    if (typeof backupRoot !== 'string' || backupRoot === '') {
      throw backupError(BACKUP_ERROR.INVALID_INPUT, 'backupRoot 必填');
    }
    if (typeof stagingDir !== 'string' || stagingDir === '') {
      throw backupError(BACKUP_ERROR.INVALID_INPUT, 'stagingDir 必填');
    }
    if (fs.existsSync(stagingDir) && fs.readdirSync(stagingDir).length > 0) {
      throw backupError(
        BACKUP_ERROR.TARGET_NOT_EMPTY,
        `恢复目标目录非空，拒绝覆盖：${stagingDir}`,
      );
    }

    // 1) 读 Manifest
    const manifestFile = path.join(backupRoot, 'manifest.json');
    if (!fs.existsSync(manifestFile)) {
      throw backupError(BACKUP_ERROR.MANIFEST_INVALID, '缺少 manifest.json');
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (error) {
      throw backupError(BACKUP_ERROR.MANIFEST_INVALID, `manifest.json 无法解析：${error?.message}`);
    }
    if (manifest.manifestVersion !== BACKUP_MANIFEST_VERSION) {
      throw backupError(
        BACKUP_ERROR.MANIFEST_INVALID,
        `不支持的 manifest 版本：${manifest.manifestVersion}`,
      );
    }
    if (!Array.isArray(manifest.files)) {
      throw backupError(BACKUP_ERROR.MANIFEST_INVALID, 'manifest 缺少 files 列表');
    }

    // 2) HMAC 校验
    let hmacVerified = null;
    if (manifest.hmac) {
      if (!hmacProvider || typeof hmacProvider.verify !== 'function') {
        throw backupError(
          BACKUP_ERROR.HMAC_MISSING,
          '备份带 HMAC 签名，但本机没有可用的验证密钥',
        );
      }
      const { hmac: hmacBlock, ...rest } = manifest;
      const ok = await hmacProvider.verify({
        canonical: canonicalJson(rest),
        expected: hmacBlock,
      });
      if (!ok) {
        throw backupError(BACKUP_ERROR.HMAC_INVALID, 'Manifest HMAC 校验失败（可能被篡改）');
      }
      hmacVerified = true;
    } else if (verifyHmac) {
      hmacVerified = false; // 未签名备份：允许恢复但不标记为可信
    }

    // 3) 逐文件校验 hash
    const verifiedFiles = [];
    for (const entry of manifest.files) {
      const full = path.join(backupRoot, entry.relativePath);
      if (!fs.existsSync(full)) {
        throw backupError(
          BACKUP_ERROR.FILE_MISSING,
          `备份文件缺失：${entry.relativePath}`,
          { relativePath: entry.relativePath },
        );
      }
      const actualSize = fs.statSync(full).size;
      if (actualSize !== entry.size) {
        throw backupError(
          BACKUP_ERROR.HASH_MISMATCH,
          `文件大小不符：${entry.relativePath}（期望 ${entry.size}，实际 ${actualSize}）`,
          { relativePath: entry.relativePath },
        );
      }
      const actualSha = sha256File(full);
      if (actualSha !== entry.sha256) {
        throw backupError(
          BACKUP_ERROR.HASH_MISMATCH,
          `文件 SHA-256 不符：${entry.relativePath}`,
          { relativePath: entry.relativePath, expected: entry.sha256, actual: actualSha },
        );
      }
      verifiedFiles.push(entry);
    }

    // 4) 复制到 staging 并解密数据库
    fs.mkdirSync(stagingDir, { recursive: true });
    const restoredDbs = {};
    for (const entry of verifiedFiles) {
      const src = path.join(backupRoot, entry.relativePath);
      if (entry.kind === 'database' && entry.encrypted) {
        if (!keyProvider) {
          throw backupError(
            BACKUP_ERROR.DECRYPT_FAILED,
            `备份加密，但没有可用的 keyProvider 解密 ${entry.store}`,
          );
        }
        const blob = fs.readFileSync(src);
        let plaintext;
        try {
          const dec = await decryptContent({
            keyProvider, blob,
            objectId: `backup:${manifest.backupId}:${entry.store}`,
            version: 1,
            expectedPlaintextHash: entry.plaintextHash ?? null,
          });
          plaintext = dec.plaintext;
        } catch (error) {
          throw backupError(
            BACKUP_ERROR.DECRYPT_FAILED,
            `解密 ${entry.store} 失败：${error?.code ?? error?.message}`,
            { store: entry.store },
          );
        }
        const dest = path.join(stagingDir, `${entry.store}.db`);
        fs.writeFileSync(dest, plaintext);
        restoredDbs[entry.store] = dest;
      } else {
        const dest = path.join(stagingDir, entry.relativePath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        if (entry.kind === 'database') {
          restoredDbs[entry.store] = dest;
        }
      }
    }

    // 5) 检查数据库可打开且 schema 版本匹配
    const schemaChecks = [];
    for (const [name, file] of Object.entries(restoredDbs)) {
      const expected = manifest.stores?.[name]?.dbSchemaVersion ?? null;
      try {
        // 动态导入，避免顶层依赖
        const { openDatabase } = await import('../persistence/database-adapter.mjs');
        const db = openDatabase(file, { busyTimeoutMs: 1000 });
        try {
          const row = db.get('PRAGMA user_version');
          const actual = Number(row?.user_version ?? 0);
          const integrity = db.get('PRAGMA integrity_check');
          schemaChecks.push({
            store: name,
            actualVersion: actual,
            expectedVersion: expected,
            match: expected === null || actual === expected,
            integrity: integrity?.integrity_check === 'ok',
          });
        } finally {
          db.close();
        }
      } catch (error) {
        schemaChecks.push({
          store: name,
          error: String(error?.message ?? error).slice(0, 160),
          match: false,
          integrity: false,
        });
      }
    }

    const schemaMismatch = schemaChecks.filter((c) => !c.match);
    if (schemaMismatch.length > 0) {
      throw backupError(
        BACKUP_ERROR.SCHEMA_MISMATCH,
        `恢复后 schema 版本不匹配：${schemaMismatch.map((c) => c.store).join(', ')}`,
        { checks: schemaChecks },
      );
    }
    const integrityFailures = schemaChecks.filter((c) => !c.integrity);
    if (integrityFailures.length > 0) {
      throw backupError(
        BACKUP_ERROR.RESTORE_STAGING_FAILED,
        `恢复后数据库完整性检查失败：${integrityFailures.map((c) => c.store).join(', ')}`,
        { checks: schemaChecks },
      );
    }

    return {
      backupId: manifest.backupId,
      stagingDir,
      hmacVerified,
      manifest,
      verifiedFileCount: verifiedFiles.length,
      schemaChecks,
      restoredDatabases: restoredDbs,
      // 明确：本函数不覆盖现有数据
      applied: false,
    };
  }

  return Object.freeze({
    backup, restoreStaging,
    quiesce: coordinator,
  });
}

/**
 * 基于 Key Provider 的 HMAC Provider。
 *
 * 用 DPAPI 保护的 HMAC 密钥对 Manifest 签名。
 * 换 Windows 用户后无法验证（这是 DPAPI CurrentUser 的必然结果）。
 */
export function createHmacProvider({ keyProvider, now = () => Date.now() } = {}) {
  let hmacKey = null;
  let keyId = null;

  async function ensureKey() {
    if (hmacKey !== null) return;
    // 复用 Key Provider 的 KEK 派生 HMAC 密钥：
    // 取当前 KEK 包装一个固定的「HMAC 种子」，得到稳定派生值。
    // 说明：这是简化实现——真实生产应使用独立的 HMAC 密钥并单独轮换。
    const seed = Buffer.from('committee-backup-hmac-v1', 'utf8');
    const wrapped = await keyProvider.wrapKey({ dek: crypto.createHash('sha256').update(seed).digest() });
    hmacKey = crypto.createHmac('sha256', wrapped.wrapped).update(seed).digest();
    keyId = wrapped.keyId;
  }

  return {
    async sign(canonicalString) {
      await ensureKey();
      const value = crypto.createHmac('sha256', hmacKey)
        .update(canonicalString, 'utf8').digest('hex');
      return { algorithm: 'hmac-sha256', keyId, value };
    },

    async verify({ canonical, expected }) {
      await ensureKey();
      const actual = crypto.createHmac('sha256', hmacKey)
        .update(canonical, 'utf8').digest('hex');
      if (typeof expected?.value !== 'string') return false;
      const a = Buffer.from(actual, 'hex');
      const b = Buffer.from(expected.value, 'hex');
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    },

    async inspect() {
      await ensureKey();
      return { algorithm: 'hmac-sha256', keyId, derived: true };
    },
  };
}

// SQLite 全库加密可行性评估（POC-08）。
//
// 这是**评估**，不是实现。结论必须由真实读数支撑。
//
// 本模块提供一个可执行的验证函数：给定一个 SQLite 文件，
// 检查它是否是明文（能读到 SQLite 头与明文内容）。
// 用于在 Security Posture 中如实报告「SQLite 未加密」。

import fs from 'node:fs';
import path from 'node:path';

/** SQLite 文件魔数。 */
export const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'binary');

/**
 * 探测一个 SQLite 文件是否明文。
 *
 * @param {object} options
 * @param {string} options.dbFile 主数据库文件
 * @param {string[]} [options.markers] 期望在明文里出现的字符串（用于确认内容可读）
 */
export function probeSqliteEncryption({ dbFile, markers = [] } = {}) {
  if (typeof dbFile !== 'string' || dbFile === '') {
    return { exists: false, readable: false, reason: '未提供数据库文件' };
  }
  if (!fs.existsSync(dbFile)) {
    return { exists: false, readable: false, reason: '文件不存在' };
  }

  // 主文件 + WAL + SHM：任一含明文都算未加密
  const candidates = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]
    .filter((f) => fs.existsSync(f));
  const chunks = candidates.map((f) => fs.readFileSync(f));
  const combined = Buffer.concat(chunks);

  const hasMagic = combined.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
  const foundMarkers = markers.filter((m) => combined.includes(Buffer.from(m, 'utf8')));

  return {
    exists: true,
    readable: hasMagic,
    filesScanned: candidates.map((f) => path.basename(f)),
    bytesScanned: combined.length,
    hasSqliteMagic: hasMagic,
    // 只要读到 SQLite 头，就说明是明文 SQLite（未加密）
    plaintext: hasMagic,
    markerHits: foundMarkers,
    allMarkersFound: markers.length > 0 && foundMarkers.length === markers.length,
    verdict: hasMagic
      ? 'sqlite_plaintext_confirmed'
      : 'not_a_plaintext_sqlite_file',
    // 明确：这不能证明「加密了」，只证明「不是明文 SQLite」
    note: hasMagic
      ? '数据库为明文 SQLite：可离线读取表结构与内容'
      : '未读到 SQLite 头（可能是加密格式，或文件损坏）',
  };
}

/**
 * SQLCipher 可行性评估的结论（基于本机真实条件）。
 *
 * 这些不是猜测，而是可核对的判断依据：
 *   - Node 26 的 node:sqlite 是内置模块，不接受第三方 VFS/编解码器
 *   - SQLCipher 需要编译带 SQLCIPHER 宏的 SQLite 原生扩展
 *   - 引入它需要 node-gyp / MSVC 构建链，属于系统级依赖
 */
export const SQLCIPHER_ASSESSMENT = Object.freeze({
  considered: true,
  decision: 'not_adopted',
  status: 'sqlite_encryption_unavailable',
  reasons: Object.freeze([
    'node:sqlite 是 Node 内置模块，不接受第三方加密 VFS 或编解码器',
    'SQLCipher 需要自行编译带 SQLCIPHER 宏的原生 SQLite 扩展',
    '编译需要 node-gyp + MSVC 工具链，属于系统级依赖（本阶段不自动安装）',
    '引入后需要迁移全部既有数据库，并处理 WAL/SHM 加密',
    '本机无验证过的构建产物，无法声称可用',
  ]),
  // 已采取的替代措施
  mitigations: Object.freeze([
    'Blob 内容用 AES-256-GCM 信封加密（已实现）',
    'KEK 由 Windows DPAPI CurrentUser 保护并持久化（已实现）',
    '备份默认加密并用 HMAC 签名（已实现）',
    '数据库目录 ACL 收紧到当前用户（已实现）',
    '建议用户启用 BitLocker 做磁盘级保护（部署建议，非本系统能力）',
  ]),
  // 明确不声称的事
  notClaimed: Object.freeze([
    '不声称 SQLite 数据库已加密',
    '不声称元数据受保护',
    '不把磁盘加密等同于应用级数据库加密',
  ]),
});

/**
 * 生成评估报告（供文档与 UI 使用）。
 */
export function buildSqliteEncryptionReport({ dbFiles = [], markers = {} } = {}) {
  const probes = dbFiles.map((dbFile) => {
    const name = path.basename(dbFile).replace(/\.db$/, '');
    return {
      database: name,
      file: path.basename(dbFile),
      ...probeSqliteEncryption({ dbFile, markers: markers[name] ?? [] }),
    };
  });
  const anyPlaintext = probes.some((p) => p.plaintext === true);
  return {
    assessment: SQLCIPHER_ASSESSMENT,
    probes,
    overallStatus: anyPlaintext ? 'sqlite_encryption_unavailable' : 'unknown',
    // 只要有任何明文库，就不能声称加密
    sqliteEncrypted: anyPlaintext ? false : null,
    note: anyPlaintext
      ? '已实测确认至少一个数据库为明文 SQLite'
      : '未探测到明文 SQLite（这不等于已加密）',
  };
}

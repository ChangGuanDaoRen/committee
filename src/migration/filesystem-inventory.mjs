// metadata-only 文件系统盘点（POC-06）。
//
// 严格限制（逐条对应任务书 §9.3）：
// - 默认 metadata-only：不读取文件内容
// - 不跟随 Symbolic Link / Windows Junction / Reparse Point
// - 检查真实路径，防止跳出允许的 Root
// - 排除 .git / node_modules / cache / session / 数据库 / WAL / SHM / .env / 凭据 / 私钥 / 证书
// - 限制深度、文件数、总大小
// - 权限错误记录摘要，不反复尝试
//
// **绝不写入源路径。**

import fs from 'node:fs';
import path from 'node:path';
import { migrationError, MIGRATION_ERROR } from './migration-errors.mjs';

/** 默认排除的目录名。 */
export const EXCLUDED_DIRS = Object.freeze([
  '.git', 'node_modules', '.cache', 'cache', 'caches',
  'sessions', 'session', 'data', 'logs', 'tmp', 'temp',
  '.next', '.nuxt', 'dist', 'build', '.venv', 'venv',
  '__pycache__', '.pytest_cache', '.idea', '.vscode',
]);

/** 默认排除的文件名/模式（凭据与敏感数据）。 */
export const EXCLUDED_FILE_PATTERNS = Object.freeze([
  /^\.env(\.|$)/i,
  /\.env$/i,
  /credential/i,
  /secret/i,
  /password/i,
  /\.key$/i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.crt$/i,
  /\.cer$/i,
  /token/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /\.sqlite$/i,
  /\.sqlite3$/i,
  /\.db$/i,
  /\.db-wal$/i,
  /\.db-shm$/i,
  /\.log$/i,
  /\.bak$/i,
  /\.tmp$/i,
]);

/** 默认限制。 */
export const DEFAULT_LIMITS = Object.freeze({
  maxDepth: 8,
  maxFiles: 5000,
  maxTotalBytes: 200 * 1024 * 1024,
});

function isExcludedDir(name) {
  return EXCLUDED_DIRS.includes(name.toLowerCase());
}

function isExcludedFile(name) {
  return EXCLUDED_FILE_PATTERNS.some((re) => re.test(name));
}

/** 判断是否为符号链接 / Junction / Reparse Point。 */
function isLinkOrReparse(fullPath) {
  try {
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink()) return true;
    // Windows: 检查 reparse point 属性
    if (process.platform === 'win32' && st.isDirectory()) {
      try {
        const real = fs.realpathSync(fullPath);
        if (path.resolve(real) !== path.resolve(fullPath)) return true;
      } catch { return true; }
    }
    return false;
  } catch {
    return true; // 无法判断时按「不安全」处理
  }
}

/**
 * 盘点一个来源目录（metadata-only）。
 *
 * @param {object} options
 * @param {string} options.rootPath 允许的根目录
 * @param {object} [options.limits]
 * @returns {{entries, stats, excluded, errors, truncated}}
 */
export function inventorySource({ rootPath, limits = {} }) {
  const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };

  if (typeof rootPath !== 'string' || rootPath === '') {
    throw migrationError(MIGRATION_ERROR.SOURCE_NOT_FOUND, 'rootPath 必须是非空字符串');
  }
  const root = path.resolve(rootPath);
  if (!fs.existsSync(root)) {
    throw migrationError(
      MIGRATION_ERROR.SOURCE_NOT_FOUND,
      `来源目录不存在：${root}`,
      { rootPath: root },
    );
  }
  if (!fs.statSync(root).isDirectory()) {
    throw migrationError(
      MIGRATION_ERROR.SOURCE_NOT_DIRECTORY,
      `来源路径不是目录：${root}`,
    );
  }

  const entries = [];
  const excluded = [];
  const errors = [];
  let totalBytes = 0;
  let truncated = false;

  /** 递归遍历（显式栈，避免深递归爆栈）。 */
  const stack = [{ dir: root, depth: 0 }];

  while (stack.length > 0) {
    if (entries.length >= effectiveLimits.maxFiles) { truncated = true; break; }
    const { dir, depth } = stack.pop();

    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      errors.push({ dir: path.relative(root, dir), code: error?.code ?? 'UNKNOWN' });
      continue;
    }

    for (const dirent of dirents) {
      if (entries.length >= effectiveLimits.maxFiles) { truncated = true; break; }

      const fullPath = path.join(dir, dirent.name);
      const relPath = path.relative(root, fullPath);

      // 路径越界检查
      const resolved = path.resolve(fullPath);
      if (!resolved.startsWith(root + path.sep) && resolved !== root) {
        excluded.push({ relPath, reason: 'path_escape' });
        continue;
      }

      // 链接 / Junction 不跟随
      if (isLinkOrReparse(fullPath)) {
        excluded.push({ relPath, reason: 'symlink_or_reparse' });
        continue;
      }

      if (dirent.isDirectory()) {
        if (isExcludedDir(dirent.name)) {
          excluded.push({ relPath, reason: 'excluded_dir' });
          continue;
        }
        if (depth + 1 > effectiveLimits.maxDepth) {
          excluded.push({ relPath, reason: 'max_depth' });
          continue;
        }
        stack.push({ dir: fullPath, depth: depth + 1 });
        continue;
      }

      if (dirent.isFile()) {
        if (isExcludedFile(dirent.name)) {
          excluded.push({ relPath, reason: 'excluded_file' });
          continue;
        }

        let st;
        try {
          st = fs.statSync(fullPath);
        } catch (error) {
          errors.push({ relPath, code: error?.code ?? 'UNKNOWN' });
          continue;
        }

        if (totalBytes + st.size > effectiveLimits.maxTotalBytes) {
          truncated = true;
          excluded.push({ relPath, reason: 'max_total_bytes' });
          break;
        }
        totalBytes += st.size;

        // 只记录元数据，不读取内容
        entries.push({
          relPath,
          name: dirent.name,
          ext: path.extname(dirent.name).toLowerCase(),
          size: st.size,
          mtime: new Date(st.mtimeMs).toISOString(),
          depth,
        });
      }
    }
  }

  return {
    entries,
    excluded,
    errors,
    truncated,
    stats: {
      root,
      fileCount: entries.length,
      totalBytes,
      excludedCount: excluded.length,
      errorCount: errors.length,
      limits: effectiveLimits,
      // 明确标注：只读了元数据
      mode: 'metadata-only',
      contentRead: false,
    },
  };
}

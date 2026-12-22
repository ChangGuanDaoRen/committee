// Docker Build Context 构造（POC-09）。
//
// 从 my-agent 源码构造**最小**构建上下文。原目录绝对只读。
//
// 白名单原则：不确定是否必需的文件不复制。
//
// 排除项（硬性）：
//   .git / .env / 密钥 / 成员目录 / 数据库 / 会话历史 / 日志 / 凭据
//
// 安全边界：
//   - 只读源目录（不写、不改、不删）
//   - 输出目录必须是 Committee 自己的临时目录
//   - 拒绝把源目录本身当输出目录
//   - 拒绝路径穿越

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 绝不允许复制的路径模式（相对路径，小写匹配）。 */
export const FORBIDDEN_PATTERNS = Object.freeze([
  /^\.git(\/|$)/,
  /^\.env/,
  /(^|\/)\.env(\.|$)/,
  /\.pem$/,
  /\.key$/,
  /\.p12$/,
  /\.pfx$/,
  /^credentials\.json$/,
  /^vault\.json$/,
  /(^|\/)data(\/|$)/,
  /(^|\/)members?(\/|$)/,
  /(^|\/)sessions?(\/|$)/,
  /(^|\/)logs?(\/|$)/,
  /(^|\/)runs?(\/|$)/,
  /\.db$/,
  /\.db-wal$/,
  /\.db-shm$/,
  /\.sqlite3?$/,
  /(^|\/)node_modules(\/|$)/,
  /\.log$/,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.config(\/|$)/,
]);

/** 明确需要的白名单（相对路径前缀）。 */
export const DEFAULT_ALLOWLIST = Object.freeze([
  'kernel/runtime/run-coordinator.mjs',
  'kernel/runtime/agent-loop.mjs',
  'kernel/domain/',
  'kernel/model-client/',
  'kernel/llm.mjs',
  'kernel/session.mjs',
  'kernel/conversation.mjs',
  'kernel/execution-context.mjs',
  'kernel/prompt/',
  'kernel/context/',
  'kernel/goals.mjs',
  'kernel/hooks.mjs',
  'kernel/tools/index.mjs',
  'kernel/path-policy.mjs',
  'kernel/permissions.mjs',
  'kernel/runtime-fingerprint.mjs',
  'kernel/lockfile.mjs',
  'kernel/runtime/fs-atomic.mjs',
  'kernel/runtime/tool-result.mjs',
  'kernel/runtime/tool-recovery.mjs',
  'package.json',
  'package-lock.json',
]);

/**
 * 判断一个相对路径是否允许复制。
 */
export function isAllowedPath(relPath, { allowlist = DEFAULT_ALLOWLIST } = {}) {
  const normalized = relPath.replace(/\\/g, '/').toLowerCase();
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(normalized)) return { allowed: false, reason: 'forbidden_pattern' };
  }
  for (const entry of allowlist) {
    const e = entry.toLowerCase();
    if (normalized === e || normalized.startsWith(e)) {
      return { allowed: true, reason: null };
    }
  }
  return { allowed: false, reason: 'not_in_allowlist' };
}

/**
 * 构造构建上下文。
 *
 * @param {object} options
 * @param {string} options.sourceRoot my-agent 源目录（只读）
 * @param {string} options.outputDir 输出目录（Committee 临时目录内）
 * @param {string[]} [options.allowlist]
 * @param {function} [options.now]
 */
export function buildDockerContext({
  sourceRoot, outputDir, allowlist = DEFAULT_ALLOWLIST, now = () => Date.now(),
} = {}) {
  if (typeof sourceRoot !== 'string' || !fs.existsSync(sourceRoot)) {
    throw new Error(`源目录不存在：${sourceRoot}`);
  }
  if (typeof outputDir !== 'string' || outputDir === '') {
    throw new Error('必须提供输出目录');
  }

  const resolvedSource = path.resolve(sourceRoot);
  const resolvedOutput = path.resolve(outputDir);

  // 拒绝把输出目录放进源目录（会污染旧项目）
  if (resolvedOutput === resolvedSource
    || resolvedOutput.startsWith(resolvedSource + path.sep)) {
    throw new Error('输出目录不能位于源目录内（旧项目必须保持只读）');
  }

  fs.mkdirSync(path.join(resolvedOutput, 'app'), { recursive: true });

  const copied = [];
  const skipped = [];

  /** 递归遍历并按白名单复制。 */
  function walk(relBase) {
    const absDir = path.join(resolvedSource, relBase);
    if (!fs.existsSync(absDir)) return;
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // 目录本身可能被排除；先判断是否有可能命中白名单
        const norm = rel.toLowerCase();
        if (FORBIDDEN_PATTERNS.some((p) => p.test(`${norm}/`))) {
          skipped.push({ path: rel, reason: 'forbidden_pattern' });
          continue;
        }
        // 如果没有任何白名单项以此目录开头，就跳过整棵子树
        const couldMatch = allowlist.some((a) => {
          const al = a.toLowerCase();
          return al.startsWith(`${norm}/`) || norm.startsWith(al);
        });
        if (!couldMatch) {
          skipped.push({ path: rel, reason: 'no_allowlist_match' });
          continue;
        }
        walk(rel);
        continue;
      }
      if (!entry.isFile()) {
        skipped.push({ path: rel, reason: 'not_a_regular_file' });
        continue;
      }
      const decision = isAllowedPath(rel, { allowlist });
      if (!decision.allowed) {
        skipped.push({ path: rel, reason: decision.reason });
        continue;
      }
      const dest = path.join(resolvedOutput, 'app', rel);
      // 目标路径必须在输出目录内
      const resolvedDest = path.resolve(dest);
      if (!resolvedDest.startsWith(path.join(resolvedOutput, 'app') + path.sep)) {
        skipped.push({ path: rel, reason: 'path_escape' });
        continue;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(resolvedSource, rel), dest);
      copied.push(rel);
    }
  }

  walk('');

  return {
    sourceRoot: resolvedSource,
    outputDir: resolvedOutput,
    appDir: path.join(resolvedOutput, 'app'),
    copiedFiles: copied,
    skippedFiles: skipped,
    copiedCount: copied.length,
    skippedCount: skipped.length,
    generatedAt: new Date(now()).toISOString(),
    // 明确：源目录未被写入
    sourceModified: false,
  };
}

/**
 * 校验构建上下文里不含敏感文件。
 *
 * 这是最后一道防线：即使白名单写错，也不允许把凭据带进镜像。
 */
export function auditContextForSecrets({ contextDir }) {
  const findings = [];
  const suspicious = [
    { pattern: /API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY/i, label: '疑似凭据名' },
  ];

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(contextDir, full).replace(/\\/g, '/');
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;

      // 文件名检查
      if (/(^|\/)\.env/.test(rel) || /\.(pem|key|p12|pfx)$/.test(rel)) {
        findings.push({ path: rel, reason: 'forbidden_filename' });
        continue;
      }
      // 内容检查（只查小文本文件）
      const stat = fs.statSync(full);
      if (stat.size > 512 * 1024) continue;
      const text = fs.readFileSync(full, 'utf8');
      for (const s of suspicious) {
        // 只查「赋值形式」，避免误报普通单词
        const re = new RegExp(`${s.label.includes('凭据名') ? '[A-Z_]+_(?:KEY|SECRET|TOKEN|PASSWORD)\\s*[:=]\\s*[\'"]?[A-Za-z0-9_\\-]{16,}' : 'x'}`);
        if (re.test(text)) {
          findings.push({ path: rel, reason: 'possible_secret_assignment' });
        }
      }
    }
  };
  if (fs.existsSync(contextDir)) walk(contextDir);
  return { clean: findings.length === 0, findings };
}

/**
 * 计算构建上下文指纹。
 */
export function contextFingerprint({ contextDir }) {
  const hash = crypto.createHash('sha256');
  const walk = (dir, base) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(full, rel); continue; }
      if (!entry.isFile()) continue;
      hash.update(rel.replace(/\\/g, '/'));
      hash.update('\0');
      hash.update(fs.readFileSync(full));
      hash.update('\0');
    }
  };
  walk(contextDir, '');
  return hash.digest('hex');
}

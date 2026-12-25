// 把 Committee Native Agent Engine 的**唯一白名单**文件复制进 Worker Workspace。
// 安装内容必须与 ENGINE_FILES 完全一致；拒绝符号链接、路径穿越、清单外文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_FILES, ENGINE_BUNDLE_VERSION } from './engine-bundle.mjs';

export const AGENT_ENGINE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', 'agent-engine');
const PREFIX = 'src/agent-engine/';

function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

function assertSafeRelative(rel) {
  if (typeof rel !== 'string' || !rel.startsWith(PREFIX)) throw new Error(`Engine Bundle 清单非法：${rel}`);
  const relative = rel.slice(PREFIX.length);
  if (relative === '' || relative.startsWith('/') || relative.startsWith('\\') || /^[A-Za-z]:/.test(relative)) {
    throw new Error(`Engine Bundle 路径非法：${rel}`);
  }
  if (relative.split(/[\\/]/).some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`Engine Bundle 路径穿越被拒绝：${rel}`);
  }
  return relative;
}

function assertRegularNoLink(file, label) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) throw new Error(`Engine Bundle 拒绝符号链接：${label}`);
  if (!stat.isFile()) throw new Error(`Engine Bundle 不是普通文件：${label}`);
  return stat;
}

export function installAgentEngine({ workspace, engineRoot = AGENT_ENGINE_ROOT, files = ENGINE_FILES, expectedAgentFilesHash = null } = {}) {
  const dest = path.join(workspace, 'agent-engine');
  const destRoot = path.resolve(dest);
  fs.mkdirSync(dest, { recursive: true });
  const manifest = files.filter((rel) => rel.startsWith(PREFIX));
  const installed = [];
  const entries = {};
  for (const rel of manifest) {
    const relative = assertSafeRelative(rel);
    const source = path.resolve(engineRoot, relative);
    if (!source.startsWith(path.resolve(engineRoot) + path.sep)) throw new Error(`Engine Bundle 源路径越界：${rel}`);
    if (!fs.existsSync(source)) throw new Error(`Engine Bundle 缺失文件：${rel}`);
    assertRegularNoLink(source, rel);
    const target = path.resolve(destRoot, relative);
    if (!target.startsWith(destRoot + path.sep)) throw new Error(`Engine Bundle 目标路径越界：${rel}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 目标已存在且是符号链接/非普通文件 → 拒绝
    if (fs.existsSync(target)) assertRegularNoLink(target, rel);
    fs.copyFileSync(source, target);
    assertRegularNoLink(target, rel);
    if (sha256File(target) !== sha256File(source)) throw new Error(`Engine Bundle 安装 Hash 不一致：${rel}`);
    installed.push(relative.split(path.sep).join('/'));
    entries[rel] = sha256File(target);
  }
  // 目标目录只能有清单内文件（不把历史残留带进来）
  const manifestSet = new Set(manifest.map((rel) => rel.slice(PREFIX.length).split(path.sep).join('/')));
  const extra = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Engine Bundle 拒绝符号链接：${rel}`);
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (!manifestSet.has(rel)) extra.push(rel);
    }
  };
  walk(dest);
  if (extra.length > 0) throw new Error(`Engine Bundle 安装含清单外文件：${extra.join(',')}`);
  const sortedEntries = Object.fromEntries(Object.keys(entries).sort().map((k) => [k, entries[k]]));
  const installedHash = crypto.createHash('sha256').update(JSON.stringify({ version: ENGINE_BUNDLE_VERSION, entries: sortedEntries })).digest('hex');
  if (expectedAgentFilesHash && installedHash !== expectedAgentFilesHash) {
    throw new Error('Engine Bundle 安装 Hash 与 Parent 期望不一致');
  }
  fs.writeFileSync(path.join(workspace, 'installed-engine-manifest.json'), JSON.stringify({
    version: ENGINE_BUNDLE_VERSION, agentFilesHash: installedHash,
    files: sortedEntries,
  }));
  return { installed: true, dest, files: installed.sort(), installedHash };
}

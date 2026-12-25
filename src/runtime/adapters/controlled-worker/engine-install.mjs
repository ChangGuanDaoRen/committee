// 把 Committee Native Agent Engine 的**唯一白名单**文件复制进 Worker Workspace。
// 安装内容必须与 ENGINE_FILES 完全一致；禁止递归复制清单外文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_FILES, ENGINE_BUNDLE_VERSION } from './engine-bundle.mjs';

export const AGENT_ENGINE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', 'agent-engine');
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');

function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

export function installAgentEngine({ workspace, engineRoot = AGENT_ENGINE_ROOT, files = ENGINE_FILES } = {}) {
  const dest = path.join(workspace, 'agent-engine');
  fs.mkdirSync(dest, { recursive: true });
  const manifest = files.filter((rel) => rel.startsWith('src/agent-engine/'));
  const installed = [];
  for (const rel of manifest) {
    const relative = rel.slice('src/agent-engine/'.length);
    const source = path.join(engineRoot, relative);
    if (!fs.existsSync(source)) throw new Error(`Engine Bundle 缺失文件：${rel}`);
    const target = path.join(dest, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    if (sha256File(target) !== sha256File(source)) throw new Error(`Engine Bundle 安装 Hash 不一致：${rel}`);
    installed.push(relative.split(path.sep).join('/'));
  }
  // 目标目录只能有清单内文件（不把历史残留带进来）
  const manifestSet = new Set(manifest.map((rel) => rel.slice('src/agent-engine/'.length).split(path.sep).join('/')));
  const extra = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (!manifestSet.has(rel)) extra.push(rel);
    }
  };
  walk(dest);
  if (extra.length > 0) throw new Error(`Engine Bundle 安装含清单外文件：${extra.join(',')}`);
  const installedEntries = Object.fromEntries(manifest.map((rel) => [rel, sha256File(path.join(dest, rel.slice('src/agent-engine/'.length)))]));
  const installedHash = crypto.createHash('sha256').update(JSON.stringify({ version: ENGINE_BUNDLE_VERSION, entries: installedEntries })).digest('hex');
  return { installed: true, dest, files: installed.sort(), installedHash };
}

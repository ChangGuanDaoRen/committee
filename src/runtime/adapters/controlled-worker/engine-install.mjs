// 把 Committee Native Agent Engine 白名单文件复制进 Worker Workspace。
// 只复制 src/agent-engine 下的 .mjs 文件；不复制任何外部 Runtime、凭据或用户数据。
import fs from 'node:fs';
import path from 'node:path';

export const AGENT_ENGINE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', 'agent-engine');

export function installAgentEngine({ workspace, engineRoot = AGENT_ENGINE_ROOT } = {}) {
  const dest = path.join(workspace, 'agent-engine');
  fs.mkdirSync(dest, { recursive: true });
  const files = [];
  for (const entry of fs.readdirSync(engineRoot, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
    const source = path.join(entry.parentPath ?? entry.path, entry.name);
    const rel = path.relative(engineRoot, source);
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    files.push(rel.split(path.sep).join('/'));
  }
  return { installed: true, dest, files: files.sort() };
}

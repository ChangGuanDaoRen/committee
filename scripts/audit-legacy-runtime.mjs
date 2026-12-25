#!/usr/bin/env node
// POC-12.4 静态审计：活跃生产源码/Worker Bundle/CI/npm scripts 不得加载旧 Agent Runtime。
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const WHITELIST = new Set([
  'src/migration/my-agent-asset-mapper.mjs',
  'scripts/audit-legacy-runtime.mjs',
  'src/runtime/bridge/worker.mjs', // POC-09 Docker 历史模块，不在默认 Runtime 注册
  'src/runtime/adapters/docker-worker/build-context.mjs',
]);
const patterns = [
  /COMMITTEE_MY_AGENT_ROOT/,
  /myAgentRoot/,
  /src\/runtime\/adapters\/my-agent/,
  /adapters\/my-agent/,
  /poc04:my-agent/,
];
const findings = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory()) { if (!['node_modules', 'temp', '.git'].includes(entry.name)) walk(full); continue; }
    if (!/\.(mjs|js|json|yml|yaml)$/.test(entry.name) || WHITELIST.has(rel)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const pattern of patterns) if (pattern.test(text)) findings.push({ file: rel, pattern: pattern.source });
  }
}
for (const d of ['src', 'scripts', 'tests', '.github']) walk(path.join(root, d));
for (const file of ['package.json', 'README.md']) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, 'utf8');
  for (const pattern of patterns) if (pattern.test(text)) findings.push({ file, pattern: pattern.source });
}
if (findings.length > 0) {
  console.error(JSON.stringify({ ok: false, findings }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, findings: [], whitelisted: [...WHITELIST] }, null, 2));

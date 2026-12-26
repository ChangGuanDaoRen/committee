#!/usr/bin/env node
// 非 Docker 测试入口（POC-11）。
//
// 为什么需要单独入口：
// 本机没有 Docker，Docker 相关测试只能 skip。把 skip 混在「全量测试」里，
// 会让「全绿」看起来像「什么都验证过了」。这里显式排除 Docker 测试文件，
// 剩下的每一个测试文件都必须真跑。
//
// 排除规则（只按路径，不按内容）：
//   - tests/docker/**                          Docker Worker Adapter 测试
//   - tests/sandbox/docker-integration.test.mjs Docker 隔离集成测试
//
// 不排除、不跳过、不放宽任何其他断言。
//
// 用法：
//   node scripts/test-non-docker.mjs [--json]
//   npm run test:non-docker

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const TESTS_DIR = path.join(ROOT, 'tests');
const EXCLUDED_FILES = [
  path.join(TESTS_DIR, 'sandbox', 'docker-integration.test.mjs'),
];
const EXCLUDED_DIRS = [
  path.join(TESTS_DIR, 'docker'),
];

const jsonOut = process.argv.includes('--json');

/** 递归收集测试文件，按排除规则过滤。 */
function collect(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.includes(full)) continue;
      out.push(...collect(full));
      continue;
    }
    if (!entry.name.endsWith('.test.mjs')) continue;
    if (EXCLUDED_FILES.includes(full)) continue;
    out.push(full);
  }
  return out.sort();
}

const files = collect(TESTS_DIR);
const relative = files.map((f) => path.relative(ROOT, f));

if (jsonOut) {
  console.log(JSON.stringify({
    fileCount: files.length,
    excluded: {
      files: EXCLUDED_FILES.map((f) => path.relative(ROOT, f)),
      dirs: EXCLUDED_DIRS.map((f) => path.relative(ROOT, f)),
    },
    files: relative,
  }, null, 2));
  process.exit(0);
}

console.log('非 Docker 测试（显式排除 Docker 相关文件）\n');
console.log(`  测试文件数 ${files.length}`);
console.log(`  排除目录   ${EXCLUDED_DIRS.map((f) => path.relative(ROOT, f)).join(', ') || '（无）'}`);
console.log(`  排除文件   ${EXCLUDED_FILES.map((f) => path.relative(ROOT, f)).join(', ') || '（无）'}`);
console.log('');

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, COMMITTEE_NON_DOCKER: '1' },
});

if (result.error) {
  console.error(`无法启动测试进程：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);

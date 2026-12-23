#!/usr/bin/env node
// WorkPackage 只读查询（POC-11）。
// 需要本机 data/knowledge-sources.json 配置；默认只读。
import fs from 'node:fs';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';

const args = process.argv.slice(2);
const command = args[0] ?? 'list';
const homeIdx = args.indexOf('--home');
const home = homeIdx >= 0 ? args[homeIdx + 1] : path.join(process.cwd(), 'data');

async function main() {
  fs.mkdirSync(home, { recursive: true });
  const c = openCommittee({ file: path.join(home, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  try {
    const work = c.__internal.workService;
    if (command === 'list') {
      const list = work.listWorkPackages();
      console.log(`Work Packages（${list.length}）`);
      for (const w of list) console.log(`  - ${w.workId} [${w.status}] ${w.title} (project=${w.projectId})`);
      return;
    }
    if (command === 'status') {
      const list = work.listWorkPackages();
      const byStatus = {};
      for (const w of list) byStatus[w.status] = (byStatus[w.status] ?? 0) + 1;
      console.log('WorkPackage 状态分布');
      for (const [k, v] of Object.entries(byStatus)) console.log(`  ${k}: ${v}`);
      return;
    }
    console.error(`未知子命令：${command}（可用：list | status）`);
    process.exitCode = 2;
  } finally {
    c.close();
  }
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

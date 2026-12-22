#!/usr/bin/env node
// 统一备份 CLI（POC-08）。
//
// 用法：
//   node scripts/backup-cli.mjs create --home <dir> [--target <dir>]
//   node scripts/backup-cli.mjs verify --backup <dir>
//   node scripts/backup-cli.mjs restore-staging --backup <dir> --staging <dir>
//
// 安全边界：
//   - create 会短暂 quiesce（本进程内阻止新写入）
//   - restore-staging **不覆盖任何现有数据**
//   - 正式覆盖必须由你单独执行

import fs from 'node:fs';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';

const args = process.argv.slice(2);
const command = args[0];

function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}

const home = flag('home', path.join(process.cwd(), 'data'));

function human(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

async function main() {
  if (command === 'create') {
    const target = flag('target', path.join(home, 'backups', new Date().toISOString().replace(/[:.]/g, '-')));
    fs.mkdirSync(target, { recursive: true });
    const c = openCommittee({ file: path.join(home, 'org.db'), mode: MODES.TEST_ONLY });
    try {
      const result = await c.backup.create({ targetDir: target });
      console.log('备份完成\n');
      console.log(`  backupId        ${result.backupId}`);
      console.log(`  目录            ${result.root}`);
      console.log(`  加密            ${result.manifest.encrypted ? '是' : '否'}`);
      console.log(`  HMAC 签名       ${result.signed ? '是' : '否'}`);
      console.log(`  Store 数        ${Object.keys(result.manifest.stores).length}`);
      console.log(`  文件数          ${result.manifest.totals.fileCount}`);
      console.log(`  总大小          ${human(result.manifest.totals.bytes)}`);
      console.log('');
      console.log('  各 Store：');
      for (const [name, info] of Object.entries(result.manifest.stores)) {
        const rev = info.revision === null ? '—' : String(info.revision);
        const files = info.fileCount ?? 1;
        console.log(`    ${name.padEnd(16)} revision=${rev.padEnd(8)} files=${files}`);
      }
    } finally {
      c.close();
    }
    return;
  }

  if (command === 'verify') {
    const backup = flag('backup');
    if (!backup) { console.error('用法：verify --backup <dir>'); process.exitCode = 2; return; }
    const staging = path.join(flag('staging', path.join(process.cwd(), 'temp', 'restore-verify')),
      new Date().toISOString().replace(/[:.]/g, '-'));
    const c = openCommittee({ file: path.join(home, 'org.db'), mode: MODES.TEST_ONLY });
    try {
      const r = await c.backup.restoreStaging({ backupRoot: backup, stagingDir: staging });
      console.log('备份校验通过\n');
      console.log(`  backupId        ${r.backupId}`);
      console.log(`  HMAC            ${r.hmacVerified === true ? '已验证' : (r.hmacVerified === false ? '未签名' : '—')}`);
      console.log(`  校验文件数      ${r.verifiedFileCount}`);
      console.log(`  恢复目录        ${r.stagingDir}`);
      console.log(`  是否已应用      ${r.applied ? '是（不应发生）' : '否（仅 staging）'}`);
      console.log('');
      console.log('  各库 schema：');
      for (const s of r.schemaChecks) {
        console.log(`    ${s.store.padEnd(16)} v${s.actualVersion}  匹配=${s.match}  完整=${s.integrity}`);
      }
    } finally {
      c.close();
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
    return;
  }

  if (command === 'restore-staging') {
    const backup = flag('backup');
    const staging = flag('staging');
    if (!backup || !staging) {
      console.error('用法：restore-staging --backup <dir> --staging <dir>');
      process.exitCode = 2; return;
    }
    const c = openCommittee({ file: path.join(home, 'org.db'), mode: MODES.TEST_ONLY });
    try {
      const r = await c.backup.restoreStaging({ backupRoot: backup, stagingDir: staging });
      console.log('已恢复到 staging（**未覆盖现有数据**）\n');
      console.log(`  目录            ${r.stagingDir}`);
      console.log(`  校验文件数      ${r.verifiedFileCount}`);
      console.log('');
      console.log('  正式切换必须由你单独执行：');
      console.log('    1. 停掉控制台');
      console.log('    2. 备份当前数据目录');
      console.log('    3. 用 staging 内容替换（或切换到版本化数据目录）');
      console.log('    4. 启动并验证');
    } finally {
      c.close();
    }
    return;
  }

  console.error('用法：create | verify | restore-staging');
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

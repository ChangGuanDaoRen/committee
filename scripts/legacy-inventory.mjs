#!/usr/bin/env node
// 旧项目资产只读盘点 CLI（POC-06）。
//
// 用法：
//   node scripts/legacy-inventory.mjs --source central --mode metadata-only --dry-run
//   node scripts/legacy-inventory.mjs --source my-agent --dry-run
//   node scripts/legacy-inventory.mjs --source central --root <临时目录>   （测试用）
//
// 安全约束：
// - 只允许两个固定别名（central / my-agent），不接受任意路径。
// - --root 只用于测试合成目录，且必须显式给出。
// - 默认 metadata-only，不读文件内容。
// - 绝不写入源路径。

import fs from 'node:fs';
import { resolveSource } from '../src/migration/legacy-source-catalog.mjs';
import { inventorySource } from '../src/migration/filesystem-inventory.mjs';
import { buildMigrationPlan, executeImport } from '../src/migration/migration-plan.mjs';
import {
  buildSummaryReport, writeDetailedReport, buildNotScannedReport,
} from '../src/migration/migration-report.mjs';

function parseArgv(argv) {
  const out = { source: null, mode: 'metadata-only', dryRun: false, root: null, import: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--source') { out.source = argv[i + 1]; i += 1; continue; }
    if (a === '--mode') { out.mode = argv[i + 1]; i += 1; continue; }
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a === '--root') { out.root = argv[i + 1]; i += 1; continue; }
    if (a === '--import') { out.import = true; continue; }
  }
  return out;
}

function main() {
  const args = parseArgv(process.argv.slice(2));

  if (args.import) {
    // 明确拒绝：本阶段不实现导入
    try { executeImport(); } catch (error) {
      console.error(`拒绝执行导入：${error.code} — ${error.message}`);
      process.exitCode = 2;
      return;
    }
  }

  if (!args.source) {
    console.error('缺少 --source（central | my-agent）');
    process.exitCode = 2;
    return;
  }

  let source;
  try {
    source = resolveSource(args.source);
  } catch (error) {
    console.error(`来源解析失败：${error.code} — ${error.message}`);
    process.exitCode = 2;
    return;
  }

  if (args.mode !== 'metadata-only') {
    console.error(`本阶段只支持 metadata-only，收到：${args.mode}`);
    process.exitCode = 2;
    return;
  }

  // 决定扫描根：--root（测试）或来源固定路径
  const scanRoot = args.root ?? source.path;

  // 真实路径存在性检查：不存在时输出 NOT SCANNED 而不是伪造
  if (!fs.existsSync(scanRoot)) {
    const report = buildNotScannedReport({ sourceAlias: source.alias });
    console.log(JSON.stringify(report, null, 2));
    console.error(`来源路径不存在：${scanRoot}`);
    process.exitCode = 1;
    return;
  }

  const inventory = inventorySource({ rootPath: scanRoot });
  const plan = buildMigrationPlan({ sourceAlias: source.alias, inventory });
  const summary = buildSummaryReport({ sourceAlias: source.alias, inventory, plan });

  // 摘要到 stdout
  console.log(JSON.stringify(summary, null, 2));

  // 详细清单写到系统临时目录（不进 Git）
  if (args.dryRun) {
    const detailed = writeDetailedReport({ sourceAlias: source.alias, inventory, plan });
    console.error(`详细清单已写入：${detailed.file}`);
    console.error(`（sha256 ${detailed.sha256.slice(0, 16)}，${detailed.bytes} 字节）`);
    console.error('注意：本报告为 metadata-only，未读取任何文件内容，未执行任何导入。');
  }
}

main();

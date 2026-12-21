// Dry-run 报告生成（POC-06）。
//
// 默认只输出聚合摘要。详细文件清单不进入 Git，写系统临时目录。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * 生成聚合摘要（不含敏感细节）。
 */
export function buildSummaryReport({ sourceAlias, inventory, plan }) {
  const byCategory = {};
  for (const entry of plan.entries) {
    const key = entry.sourceCategory ?? 'unknown';
    byCategory[key] = (byCategory[key] ?? 0) + 1;
  }
  const byStatus = {};
  for (const entry of plan.entries) {
    byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
  }

  return {
    sourceAlias,
    generatedAt: new Date().toISOString(),
    mode: 'metadata-only',
    dryRun: true,
    scanned: true,
    contentRead: false,
    stats: {
      fileCount: inventory.stats.fileCount,
      totalBytes: inventory.stats.totalBytes,
      excludedCount: inventory.stats.excludedCount,
      errorCount: inventory.stats.errorCount,
      truncated: inventory.truncated,
    },
    byCategory,
    byStatus,
    planSummary: plan.summary,
    importExecutorAvailable: false,
    notes: [
      '本报告为 metadata-only 只读盘点，未读取任何文件内容。',
      '所有分类都是迁移候选建议，不是组织事实。',
      '本阶段不实现导入执行器，不执行任何复制或写入。',
      '历史决策、工程笔记不会被自动转成正式决议或组织档案。',
    ],
  };
}

/**
 * 生成详细清单（含每条路径）。
 *
 * 写入系统临时目录下的唯一文件夹，不进入 Git。
 */
export function writeDetailedReport({ sourceAlias, inventory, plan }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `committee-migration-${sourceAlias}-`));
  const file = path.join(dir, 'detailed.json');
  const payload = {
    sourceAlias,
    generatedAt: new Date().toISOString(),
    mode: 'metadata-only',
    dryRun: true,
    entries: plan.entries,
    excluded: inventory.excluded,
    errors: inventory.errors,
    stats: inventory.stats,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(file, text, 'utf8');
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  return { dir, file, sha256: hash, bytes: Buffer.byteLength(text, 'utf8') };
}

/**
 * 「未扫描」占位报告。
 *
 * 当没有执行真实扫描时，报告必须明确显示 NOT SCANNED，
 * 不能伪造扫描完成状态。
 */
export function buildNotScannedReport({ sourceAlias }) {
  return {
    sourceAlias,
    generatedAt: new Date().toISOString(),
    mode: 'metadata-only',
    dryRun: true,
    scanned: false,
    status: 'NOT SCANNED',
    contentRead: false,
    stats: null,
    byCategory: {},
    byStatus: {},
    planSummary: null,
    importExecutorAvailable: false,
    notes: [
      '尚未执行真实扫描。',
      '本阶段不扫描真实旧项目路径，只用合成目录验证扫描器。',
      '真实路径扫描需由用户手动运行 CLI 入口。',
    ],
  };
}

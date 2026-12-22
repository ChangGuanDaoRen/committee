// 迁移 Manifest 与审批绑定（POC-08）。
//
// 在 POC-06 的 dry-run 计划之上，加入：
//   1. 不可变 Manifest（规范化序列化 + SHA-256 指纹）
//   2. 审批绑定（指纹 + 逐条选择 + 源 hash + 目标 + 规则版本 + 组织 revision）
//   3. 审批失效检测（任一变化 → 原审批作废）
//   4. Import Executor 抽象：Production 永久锁定，Test 只操作合成目录
//
// 硬约束：
//   - 不读取真实 C:\central / C:\tools\my-agent 内容
//   - 不执行真实导入
//   - Production Executor 永远抛 MIGRATION_IMPORT_LOCKED

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { migrationError, MIGRATION_ERROR } from './migration-errors.mjs';

/** Manifest 格式版本。 */
export const MIGRATION_MANIFEST_VERSION = 1;

/** 迁移规则版本。 */
export const MIGRATION_RULE_VERSION = 'poc-08-migration-rules-v1';

/** 审批状态。 */
export const APPROVAL_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  STALE: 'stale',
  EXECUTED: 'executed',
});

/**
 * 计算条目指纹。
 *
 * 覆盖所有会影响导入结果的字段；任何变化都会改变指纹。
 */
export function entryFingerprint(entry) {
  return crypto.createHash('sha256').update(canonicalJson({
    sourceAlias: entry.sourceAlias,
    sourceRelativePath: entry.sourceRelativePath,
    sourceType: entry.sourceType,
    sourceCategory: entry.sourceCategory,
    sourceSize: entry.sourceSize ?? null,
    sourceHash: entry.sourceHash ?? null,
    proposedKnowledgeKind: entry.proposedKnowledgeKind ?? null,
    proposedClassification: entry.proposedClassification ?? null,
    destination: entry.destination ?? null,
  }), 'utf8').digest('hex');
}

/**
 * 计算整个 Manifest 的指纹。
 *
 * 只覆盖内容性字段，不含审批状态与时间戳——
 * 否则审批动作本身会让指纹变化，形成死循环。
 */
export function manifestFingerprint(manifest) {
  return crypto.createHash('sha256').update(canonicalJson({
    manifestVersion: manifest.manifestVersion,
    sourceAlias: manifest.sourceAlias,
    ruleVersion: manifest.ruleVersion,
    scanSnapshot: manifest.scanSnapshot,
    entries: manifest.entries.map((e) => ({
      fingerprint: e.fingerprint,
      status: e.status,
    })),
  }), 'utf8').digest('hex');
}

/**
 * 从 dry-run 计划构建不可变 Manifest。
 *
 * @param {object} input
 * @param {object} input.plan buildMigrationPlan 的返回
 * @param {object} input.scanSnapshot 扫描快照（源路径摘要、条目数、扫描时间）
 * @param {string} [input.ruleVersion]
 */
export function buildMigrationManifest({ plan, scanSnapshot, ruleVersion = MIGRATION_RULE_VERSION } = {}) {
  if (!plan || !Array.isArray(plan.entries)) {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, 'plan 必须包含 entries');
  }
  if (!scanSnapshot || typeof scanSnapshot !== 'object') {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, 'scanSnapshot 必填');
  }

  const entries = plan.entries.map((entry) => {
    const enriched = {
      sourceAlias: entry.sourceId ?? plan.sourceAlias,
      sourceRelativePath: entry.sourceRelativePath,
      sourceType: entry.sourceType,
      sourceCategory: entry.sourceCategory,
      sourceSize: entry.sourceSize ?? null,
      sourceHash: entry.sourceHash ?? null,
      proposedKnowledgeKind: entry.proposedKnowledgeKind ?? null,
      proposedClassification: entry.proposedClassification ?? null,
      destination: entry.destination ?? null,
      confidence: entry.confidence ?? 'low',
      reason: entry.reason ?? '',
      status: entry.status,
      requiresHumanReview: entry.requiresHumanReview === true,
      producesOfficialFact: false,
    };
    return { ...enriched, fingerprint: entryFingerprint(enriched) };
  }).sort((a, b) => a.sourceRelativePath.localeCompare(b.sourceRelativePath));

  const manifest = Object.freeze({
    manifestVersion: MIGRATION_MANIFEST_VERSION,
    sourceAlias: plan.sourceAlias,
    ruleVersion,
    scanSnapshot,
    createdAt: new Date().toISOString(),
    entries: Object.freeze(entries.map((e) => Object.freeze(e))),
    summary: {
      total: entries.length,
      candidate: entries.filter((e) => e.status === 'candidate').length,
      excluded: entries.filter((e) => e.status === 'excluded').length,
      needsReview: entries.filter((e) => e.status === 'needs_review').length,
    },
    // 明确：本 Manifest 不产生正式组织事实
    producesOfficialFact: false,
    executed: false,
  });

  const fingerprint = manifestFingerprint(manifest);
  return Object.freeze({ ...manifest, fingerprint });
}

/**
 * 序列化 Manifest 为规范化字符串（可复现）。
 */
export function serializeManifest(manifest) {
  return canonicalJson({
    manifestVersion: manifest.manifestVersion,
    sourceAlias: manifest.sourceAlias,
    ruleVersion: manifest.ruleVersion,
    scanSnapshot: manifest.scanSnapshot,
    createdAt: manifest.createdAt,
    entries: manifest.entries,
    summary: manifest.summary,
    producesOfficialFact: manifest.producesOfficialFact,
    executed: manifest.executed,
  });
}

/**
 * 创建审批记录。
 *
 * 审批必须绑定：
 *   - Manifest 指纹
 *   - 被选择的具体条目指纹集合
 *   - 组织 revision
 *   - 规则版本
 *
 * @param {object} input
 * @param {object} input.manifest
 * @param {string[]} input.selectedFingerprints
 * @param {string} input.approvedBy
 * @param {number} input.orgRevision
 * @param {string} [input.note]
 * @param {function} [input.now]
 */
export function createApproval({
  manifest, selectedFingerprints, approvedBy, orgRevision,
  note = '', now = () => Date.now(),
} = {}) {
  if (!manifest || typeof manifest.fingerprint !== 'string') {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, '需要带指纹的 Manifest');
  }
  if (!Array.isArray(selectedFingerprints) || selectedFingerprints.length === 0) {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, '必须至少选择一个条目');
  }
  if (typeof approvedBy !== 'string' || approvedBy === '') {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, 'approvedBy 必填');
  }
  if (!Number.isInteger(orgRevision) || orgRevision < 0) {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, 'orgRevision 必须是非负整数');
  }

  // 所有被选择的条目必须真实存在于 Manifest
  const byFingerprint = new Map(manifest.entries.map((e) => [e.fingerprint, e]));
  const selected = [];
  for (const fp of selectedFingerprints) {
    const entry = byFingerprint.get(fp);
    if (!entry) {
      throw migrationError(
        MIGRATION_ERROR.INVALID_OPTION,
        `审批选择了 Manifest 中不存在的条目：${fp.slice(0, 16)}`,
      );
    }
    if (entry.status === 'excluded') {
      throw migrationError(
        MIGRATION_ERROR.INVALID_OPTION,
        `审批不能选择已排除条目：${entry.sourceRelativePath}`,
      );
    }
    selected.push({
      fingerprint: entry.fingerprint,
      sourceRelativePath: entry.sourceRelativePath,
      proposedKnowledgeKind: entry.proposedKnowledgeKind,
      proposedClassification: entry.proposedClassification,
      destination: entry.destination,
    });
  }

  const approval = {
    manifestFingerprint: manifest.fingerprint,
    manifestVersion: manifest.manifestVersion,
    ruleVersion: manifest.ruleVersion,
    orgRevision,
    approvedBy,
    approvedAt: new Date(now()).toISOString(),
    selected: selected.sort((a, b) => a.sourceRelativePath.localeCompare(b.sourceRelativePath)),
    note: String(note).slice(0, 500),
    status: APPROVAL_STATUS.APPROVED,
  };

  return Object.freeze({
    ...approval,
    approvalFingerprint: crypto.createHash('sha256')
      .update(canonicalJson(approval), 'utf8').digest('hex'),
  });
}

/**
 * 校验审批是否仍然有效。
 *
 * 任何一项不匹配都抛错（默认拒绝），并给出具体原因。
 */
export function assertApprovalValid({
  approval, manifest, currentOrgRevision = null,
} = {}) {
  if (!approval || !manifest) {
    throw migrationError(MIGRATION_ERROR.APPROVAL_REQUIRED, '需要审批记录与 Manifest');
  }
  if (approval.status !== APPROVAL_STATUS.APPROVED) {
    throw migrationError(
      MIGRATION_ERROR.APPROVAL_INVALID,
      `审批状态不是 approved：${approval.status}`,
    );
  }
  if (approval.manifestFingerprint !== manifest.fingerprint) {
    throw migrationError(
      MIGRATION_ERROR.APPROVAL_STALE,
      'Manifest 已变化，原审批失效（必须重新审批）',
      { approved: approval.manifestFingerprint.slice(0, 16), current: manifest.fingerprint.slice(0, 16) },
    );
  }
  if (approval.ruleVersion !== manifest.ruleVersion) {
    throw migrationError(
      MIGRATION_ERROR.APPROVAL_STALE,
      `迁移规则版本变化（审批 ${approval.ruleVersion}，当前 ${manifest.ruleVersion}）`,
    );
  }
  if (currentOrgRevision !== null && approval.orgRevision !== currentOrgRevision) {
    throw migrationError(
      MIGRATION_ERROR.APPROVAL_STALE,
      `组织 revision 变化（审批 ${approval.orgRevision}，当前 ${currentOrgRevision}）`,
    );
  }

  // 逐条校验：条目必须仍存在且指纹一致
  const byFingerprint = new Map(manifest.entries.map((e) => [e.fingerprint, e]));
  for (const sel of approval.selected) {
    const entry = byFingerprint.get(sel.fingerprint);
    if (!entry) {
      throw migrationError(
        MIGRATION_ERROR.APPROVAL_STALE,
        `审批条目已不在 Manifest 中：${sel.sourceRelativePath}`,
      );
    }
    if (entry.sourceRelativePath !== sel.sourceRelativePath) {
      throw migrationError(
        MIGRATION_ERROR.APPROVAL_STALE,
        `条目路径变化：${sel.sourceRelativePath} → ${entry.sourceRelativePath}`,
      );
    }
    if (entry.destination !== sel.destination) {
      throw migrationError(
        MIGRATION_ERROR.APPROVAL_STALE,
        `条目目标变化：${sel.sourceRelativePath}`,
      );
    }
    if (entry.proposedClassification !== sel.proposedClassification) {
      throw migrationError(
        MIGRATION_ERROR.APPROVAL_STALE,
        `条目分类变化：${sel.sourceRelativePath}`,
      );
    }
  }

  return { valid: true, selectedCount: approval.selected.length };
}

/**
 * Import Executor 抽象。
 *
 * Production Executor 永久锁定；Test Executor 只能操作合成测试目录。
 */
export function createImportExecutor({ kind = 'production', allowedRoot = null } = {}) {
  if (kind === 'production') {
    return Object.freeze({
      kind: 'production',
      available: false,
      locked: true,
      async execute() {
        throw migrationError(
          MIGRATION_ERROR.IMPORT_LOCKED,
          'PRODUCTION IMPORT LOCKED：真实数据导入未实现，需要用户逐条批准后单独实施',
        );
      },
    });
  }

  if (kind !== 'test') {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, `未知 Executor 类型：${kind}`);
  }

  if (typeof allowedRoot !== 'string' || allowedRoot === '') {
    throw migrationError(
      MIGRATION_ERROR.INVALID_OPTION,
      'Test Executor 必须指定 allowedRoot（只允许操作合成测试目录）',
    );
  }

  const resolvedRoot = path.resolve(allowedRoot);

  /** 校验目标路径必须在 allowedRoot 内（防穿越）。 */
  function assertInsideRoot(target) {
    const resolved = path.resolve(target);
    if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
      throw migrationError(
        MIGRATION_ERROR.IMPORT_PATH_ESCAPE,
        `路径越界（只允许 ${resolvedRoot} 内）：${resolved.slice(0, 120)}`,
      );
    }
    return resolved;
  }

  return Object.freeze({
    kind: 'test',
    available: true,
    locked: false,
    allowedRoot: resolvedRoot,

    /**
     * 在测试目录内「导入」一个条目。
     *
     * 这是真实文件操作，但只发生在 allowedRoot 内，且只用于测试。
     * 不读取任何真实旧项目。
     */
    /**
     * 在测试目录内执行导入。
     *
     * 写入目标必须在 allowedRoot 内（防止越界写）。
     * 读取源目录由调用方显式传入，且必须是独立目录——
     * 生产 Executor 才是永久锁定的那个。
     *
     * 注意：本 Executor 只用于测试合成数据；它不阻止调用方把
     * sourceRoot 指向真实目录，因为**是否传入真实路径由调用方决定**。
     * 生产路径根本不走这个 Executor（production 永久抛错）。
     */
    async execute({ approval, manifest, currentOrgRevision = null, sourceRoot = null } = {}) {
      assertApprovalValid({ approval, manifest, currentOrgRevision });

      const results = [];
      for (const sel of approval.selected) {
        const entry = manifest.entries.find((e) => e.fingerprint === sel.fingerprint);
        const srcPath = sourceRoot
          ? path.resolve(sourceRoot, entry.sourceRelativePath)
          : null;
        // 写入目标必须严格在 allowedRoot 内
        const destPath = assertInsideRoot(
          path.join(resolvedRoot, 'imported', entry.sourceRelativePath),
        );

        let copied = false;
        if (srcPath !== null && fs.existsSync(srcPath)) {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.copyFileSync(srcPath, destPath);
          copied = true;
        }
        results.push({
          fingerprint: sel.fingerprint,
          sourceRelativePath: entry.sourceRelativePath,
          destination: destPath,
          copied,
          // 明确：不产生正式组织事实
          producedOfficialFact: false,
        });
      }

      return {
        kind: 'test',
        executedCount: results.length,
        results,
        producesOfficialFact: false,
      };
    },
  });
}

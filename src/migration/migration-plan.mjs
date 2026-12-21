// 迁移计划生成（POC-06）。
//
// **本阶段只生成 dry-run 计划，不实现 Import Executor。**
// 不提供自动 copy / move / import 功能。

import { classifyCentralEntry, suggestKnowledgeKindForCentral } from './central-classifier.mjs';
import { mapMyAgentEntry } from './my-agent-asset-mapper.mjs';
import { migrationError, MIGRATION_ERROR } from './migration-errors.mjs';

/** 计划条目状态。 */
export const PLAN_STATUSES = Object.freeze(['candidate', 'excluded', 'needs_review', 'blocked']);

/**
 * 生成导入候选计划。
 *
 * @param {object} input
 * @param {string} input.sourceAlias
 * @param {object} input.inventory inventorySource 的返回
 * @returns {{sourceAlias, entries, summary, executed: false}}
 */
export function buildMigrationPlan({ sourceAlias, inventory }) {
  if (!inventory || !Array.isArray(inventory.entries)) {
    throw migrationError(MIGRATION_ERROR.INVALID_OPTION, 'inventory 必须包含 entries 数组');
  }

  const entries = [];

  for (const entry of inventory.entries) {
    if (sourceAlias === 'central') {
      const cls = classifyCentralEntry(entry);
      const suggestion = suggestKnowledgeKindForCentral(cls.category);

      let status;
      if (cls.category === 'temporary_file') status = 'excluded';
      else if (cls.category === 'unknown') status = 'needs_review';
      else if (suggestion.kind === null) status = 'excluded';
      else status = 'candidate';

      entries.push({
        sourceId: sourceAlias,
        sourceRelativePath: entry.relPath,
        sourceType: 'file',
        sourceCategory: cls.category,
        proposedKnowledgeKind: suggestion.kind,
        proposedClassification: suggestion.classification,
        confidence: cls.confidence,
        reason: cls.reason,
        status,
        requiresHumanReview: true, // 全部需要人工确认
        // 明确不产生正式组织事实
        producesOfficialFact: false,
      });
      continue;
    }

    if (sourceAlias === 'my-agent') {
      const mapped = mapMyAgentEntry(entry);
      let status;
      if (mapped.status === 'exclude') status = 'excluded';
      else if (mapped.status === 'evaluate') status = 'needs_review';
      else status = 'candidate';

      entries.push({
        sourceId: sourceAlias,
        sourceRelativePath: entry.relPath,
        sourceType: 'file',
        sourceCategory: mapped.asset ?? 'unknown',
        proposedKnowledgeKind: null, // my-agent 资产不直接进知识库
        proposedClassification: null,
        confidence: mapped.status === 'map_only' ? 'low' : 'low',
        reason: mapped.note || '资产映射建议',
        status,
        requiresHumanReview: mapped.requiresHumanReview,
        producesOfficialFact: false,
      });
      continue;
    }

    throw migrationError(MIGRATION_ERROR.SOURCE_UNKNOWN, `未知来源别名：${sourceAlias}`);
  }

  const summary = {
    total: entries.length,
    candidate: entries.filter((e) => e.status === 'candidate').length,
    excluded: entries.filter((e) => e.status === 'excluded').length,
    needsReview: entries.filter((e) => e.status === 'needs_review').length,
    blocked: entries.filter((e) => e.status === 'blocked').length,
    requiresHumanReview: entries.filter((e) => e.requiresHumanReview).length,
  };

  return {
    sourceAlias,
    entries,
    summary,
    // 明确标注：没有执行任何导入
    executed: false,
    dryRun: true,
    importExecutorAvailable: false,
  };
}

/**
 * 尝试执行导入 —— 永远拒绝。
 *
 * 这个函数存在是为了让「不实现 Import Executor」成为可验证的事实，
 * 而不是文档里的一句承诺。
 */
export function executeImport() {
  throw migrationError(
    MIGRATION_ERROR.IMPORT_NOT_IMPLEMENTED,
    '本阶段不实现真实数据导入：只提供 dry-run 计划，导入需要用户明确批准后单独实施',
  );
}

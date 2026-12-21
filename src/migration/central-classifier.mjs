// C:\central 分类建议（POC-06）。
//
// **这些只是迁移候选分类，不是组织事实。**
// 不允许在没有用户审阅的情况下自动转成 OfficialArchive / Decision /
// Mandate / MeetingMinutes / RootCharter。
//
// 文件名或目录名不能作为正式事实的充分证据。

/** 分类枚举。 */
export const CENTRAL_CATEGORIES = Object.freeze([
  'personal_knowledge',
  'engineering_notes',
  'project_design',
  'historical_decision',
  'operations_record',
  'audit_record',
  'source_code',
  'temporary_file',
  'unknown',
]);

const CATEGORY_SET = new Set(CENTRAL_CATEGORIES);

/**
 * 规则表：按路径片段 + 扩展名给出建议分类与置信度。
 *
 * 置信度刻意保守：文件名不是证据，所以最高只到 medium。
 */
const PATH_RULES = Object.freeze([
  { test: (p) => /(^|[\\/])notes([\\/]|$)/i.test(p), category: 'personal_knowledge', confidence: 'medium', reason: '位于 notes 目录' },
  { test: (p) => /(^|[\\/])decisions([\\/]|$)/i.test(p), category: 'historical_decision', confidence: 'medium', reason: '位于 decisions 目录（历史判断记录，不是有效决议）' },
  { test: (p) => /(^|[\\/])committee([\\/]|$)/i.test(p), category: 'engineering_notes', confidence: 'low', reason: '位于 committee 目录（个人判断记录，不是组织档案）' },
  { test: (p) => /(^|[\\/])install([\\/]|$)/i.test(p), category: 'operations_record', confidence: 'medium', reason: '位于 install 目录（装机台账）' },
  { test: (p) => /(^|[\\/])audit([\\/]|$)/i.test(p), category: 'audit_record', confidence: 'medium', reason: '位于 audit 目录' },
  { test: (p) => /(^|[\\/])temp([\\/]|$)/i.test(p), category: 'temporary_file', confidence: 'high', reason: '位于 temp 目录' },
  { test: (p) => /(^|[\\/])bin([\\/]|$)/i.test(p), category: 'source_code', confidence: 'medium', reason: '位于 bin 目录' },
  { test: (p) => /design|方案|规划|设计/i.test(p), category: 'project_design', confidence: 'low', reason: '路径含设计类关键词' },
  { test: (p) => /research|调研|研究/i.test(p), category: 'personal_knowledge', confidence: 'low', reason: '路径含研究类关键词' },
]);

const EXT_RULES = Object.freeze({
  '.md': { category: 'personal_knowledge', confidence: 'low', reason: 'Markdown 文档' },
  '.txt': { category: 'personal_knowledge', confidence: 'low', reason: '文本文件' },
  '.json': { category: 'engineering_notes', confidence: 'low', reason: 'JSON 数据/配置' },
  '.mjs': { category: 'source_code', confidence: 'medium', reason: 'ESM 源码' },
  '.js': { category: 'source_code', confidence: 'medium', reason: 'JavaScript 源码' },
  '.py': { category: 'source_code', confidence: 'medium', reason: 'Python 源码' },
  '.ts': { category: 'source_code', confidence: 'medium', reason: 'TypeScript 源码' },
  '.yml': { category: 'engineering_notes', confidence: 'low', reason: 'YAML 配置' },
  '.yaml': { category: 'engineering_notes', confidence: 'low', reason: 'YAML 配置' },
  '.bak': { category: 'temporary_file', confidence: 'high', reason: '备份文件' },
  '.log': { category: 'temporary_file', confidence: 'high', reason: '日志文件' },
});

/**
 * 给一个文件条目建议分类。
 *
 * @param {object} entry { relPath, ext }
 * @returns {{category, confidence, reason, requiresHumanReview}}
 */
export function classifyCentralEntry(entry) {
  const relPath = String(entry.relPath ?? '');
  const ext = String(entry.ext ?? '').toLowerCase();

  // 路径规则优先
  for (const rule of PATH_RULES) {
    if (rule.test(relPath)) {
      return {
        category: rule.category,
        confidence: rule.confidence,
        reason: rule.reason,
        requiresHumanReview: true, // 全部需要人工确认
      };
    }
  }

  // 扩展名规则
  const extRule = EXT_RULES[ext];
  if (extRule) {
    return {
      category: extRule.category,
      confidence: extRule.confidence,
      reason: extRule.reason,
      requiresHumanReview: true,
    };
  }

  return {
    category: 'unknown',
    confidence: 'low',
    reason: '无法从元数据判断',
    requiresHumanReview: true,
  };
}

/**
 * 把 central 分类映射到建议的 Knowledge Kind。
 *
 * **注意：这是「建议」，不是自动导入。**
 * 特别是：绝不映射成 official_archive / Decision / Mandate。
 */
export function suggestKnowledgeKindForCentral(category) {
  switch (category) {
    case 'personal_knowledge':
    case 'engineering_notes':
    case 'project_design':
    case 'historical_decision':
      // 全部建议为「个人知识」，绝不自动变成委员会公共知识或正式决议
      return { kind: 'personal_private', classification: 'confidential' };
    case 'operations_record':
    case 'audit_record':
      return { kind: 'personal_private', classification: 'confidential' };
    case 'source_code':
      return { kind: null, classification: null }; // 源码不建议进知识库
    case 'temporary_file':
      return { kind: null, classification: null }; // 临时文件建议排除
    default:
      return { kind: null, classification: null };
  }
}

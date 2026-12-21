// 旧项目来源目录（POC-06）。
//
// 只允许两个固定别名，不接受浏览器或调用方提交任意文件系统路径。

import { migrationError, MIGRATION_ERROR } from './migration-errors.mjs';

/**
 * 固定来源别名表。
 *
 * central  —— 用户个人工作记录、长期知识、决策、历史资料、工程台账
 * my-agent —— 现有 Agent Runtime 与工具基础设施
 *
 * 两者都**不是** Committee 的组织档案库。
 */
export const LEGACY_SOURCES = Object.freeze({
  central: Object.freeze({
    alias: 'central',
    path: 'C:\\central',
    role: 'personal-work-records',
    description: '用户个人工作记录与工程台账，不是组织档案库',
    defaultMode: 'metadata-only',
  }),
  'my-agent': Object.freeze({
    alias: 'my-agent',
    path: 'C:\\tools\\my-agent',
    role: 'agent-runtime',
    description: '现有 Agent Runtime 与工具基础设施，不是待整体搬迁的旧组织系统',
    defaultMode: 'metadata-only',
  }),
});

/** 解析别名到来源定义。 */
export function resolveSource(alias) {
  const src = LEGACY_SOURCES[alias];
  if (!src) {
    throw migrationError(
      MIGRATION_ERROR.SOURCE_UNKNOWN,
      `未知来源别名：${String(alias)}（允许：${Object.keys(LEGACY_SOURCES).join(', ')}）`,
      { alias, allowed: Object.keys(LEGACY_SOURCES) },
    );
  }
  return src;
}

/** 列出所有来源。 */
export function listSources() {
  return Object.values(LEGACY_SOURCES).map((s) => ({
    alias: s.alias,
    role: s.role,
    description: s.description,
    defaultMode: s.defaultMode,
    // 不在列表接口暴露真实绝对路径的完整值（UI 只需要别名）
    pathHint: s.path.replace(/\\/g, '/'),
  }));
}

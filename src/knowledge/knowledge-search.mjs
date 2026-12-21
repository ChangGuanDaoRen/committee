// Knowledge 搜索（POC-06）。
//
// 关键约束：
// 1. 只返回有权查看的项目（逐项过权限）。
// 2. 不通过总数泄露不可见内容。
// 3. 不返回未授权的 Title / 摘要 / 来源路径。
//
// 实现方式：先取候选（LIKE 有界匹配），再逐项过访问策略。
// 不引入第三方搜索服务；若 FTS5 不可用也能工作。

import { checkScopeAccess } from './knowledge-access-policy.mjs';

/** 单次搜索最多返回条数。 */
export const MAX_SEARCH_RESULTS = 100;

/**
 * 搜索知识项。
 *
 * @param {object} input
 * @param {object} input.store Knowledge Store
 * @param {object} input.orgStore Org Store
 * @param {string} input.principalId
 * @param {string} [input.query=''] 关键词（空表示列出可见项）
 * @param {object} [input.filter] { kind, classification, committeeId }
 */
export function searchKnowledge({ store, orgStore, principalId, query = '', filter = {} }) {
  const org = orgStore.readSnapshot();
  const all = store.listItems({ status: 'active' });

  const needle = String(query ?? '').trim().toLowerCase();

  const results = [];
  for (const item of all) {
    // 过滤条件
    if (filter.kind && item.kind !== filter.kind) continue;
    if (filter.classification && item.classification !== filter.classification) continue;
    if (filter.committeeId && item.committee_id !== filter.committeeId) continue;

    // 权限：逐项检查，未授权项不进入结果（也不计入总数）
    const scopeCheck = checkScopeAccess({
      item: {
        kind: item.kind,
        owner_principal_id: item.ownerPrincipalId,
        committee_id: item.committeeId,
        role_definition_id: item.roleDefinitionId,
      },
      principalId,
      snapshot: org,
    });
    if (!scopeCheck.allowed) continue;

    // 文本匹配（title + summary）
    if (needle !== '') {
      const haystack = `${item.title} ${item.summary}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
    }

    results.push({
      itemId: item.itemId,
      kind: item.kind,
      title: item.title,
      summary: item.summary,
      classification: item.classification,
      committeeId: item.committee_id,
      ownerPrincipalId: item.owner_principal_id,
      currentVersion: item.current_version,
      updatedAt: item.updated_at,
    });

    if (results.length >= MAX_SEARCH_RESULTS) break;
  }

  return {
    results,
    // 只报告「本次返回的可见结果数」，不报告全库总数（避免泄漏）
    returned: results.length,
    truncated: results.length >= MAX_SEARCH_RESULTS,
  };
}

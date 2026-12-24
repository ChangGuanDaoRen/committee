// Knowledge Policy Gate（POC-06）。
//
// 组织授权与对象归属是 AND 关系：
//
//   Trusted ActorContext
//   && Knowledge Action Mandate
//   && ResourceScope Match
//   && Classification Match
//   && Owner / Committee / Role Scope Match
//   && Source Authorization（若为引用项）
//
// 任一失败必须拒绝。Root / Chair / 任何职务名称都不自动绕过。

import { evaluateOrganizationPolicy } from './policy-evaluator.mjs';
import { authError, AUTH_ERROR } from './errors.mjs';
import { actionDomain } from './action-catalog.mjs';
import { checkScopeAccess } from '../knowledge/knowledge-access-policy.mjs';
import { knowledgeError, KNOWLEDGE_ERROR } from '../knowledge/knowledge-errors.mjs';

/**
 * POC-11.1：需要**显式 Source Scope** 的知识动作。
 *
 * 为什么不能沿用「空 sourceIds = 不限」：
 * 一个有 knowledge.document.read 的历史 Mandate（为别的目的签发、没有 sourceIds 约束）
 * 会被知识工具继承成「可读所有已注册 Vault」。这是权限继承漏洞。
 *
 * 因此这些动作要求命中的 Mandate 里**至少有一条**显式声明非空 sourceIds，
 * 且覆盖请求的 sourceId；没有显式来源授权 → 拒绝。
 *
 * 注意：knowledge.item.*（Committee 自己的知识项，绑定 committee/owner/role）
 * 不受此限制——它们不是外部 Vault 来源。
 */
export const SOURCE_SCOPED_ACTIONS = Object.freeze(new Set([
  'knowledge.source.read',
  'knowledge.document.read',
  'knowledge.document.create',
  'knowledge.document.append',
  'knowledge.change.propose',
  'knowledge.change.apply',
  'knowledge.audit.read',
]));

export function requiresExplicitSourceScope(action) {
  return SOURCE_SCOPED_ACTIONS.has(action);
}

/**
 * 创建 Knowledge Policy Gate。
 *
 * @param {object} deps
 * @param {object} deps.orgStore Org Store（一致性快照）
 * @param {function} deps.assertContext 本实例绑定的上下文校验
 * @param {function} [deps.now]
 */
export function createKnowledgePolicyGate({ orgStore, assertContext, now = () => Date.now() }) {
  /**
   * 授权一个知识动作。
   *
   * @param {object} input
   * @param {object} input.actorContext
   * @param {string} input.action knowledge.* / audit.*
   * @param {string} input.committeeId 目标归属委员会（knowledge 动作必填）
   * @param {object} [input.item] 目标知识项（读取/修改时提供，用于归属校验）
   * @param {string} [input.classification] 目标分类
   */
  function authorize({
    actorContext, action, committeeId, item = null, classification = null,
    sourceId = null, projectId = null,
  }) {
    const context = assertContext(actorContext);
    const principalId = context.principalId;

    const domain = actionDomain(action);
    if (domain !== 'knowledge' && domain !== 'audit') {
      throw authError(AUTH_ERROR.UNKNOWN_ACTION, `不是知识/审计动作：${String(action)}`, { action });
    }

    const snapshot = orgStore.readSnapshot();

    // 审计动作不要求 committeeId（它按 Run / Invocation 归属判断），
    // 但知识动作必须显式给出归属委员会。
    if (domain === 'knowledge') {
      if (typeof committeeId !== 'string' || committeeId === '') {
        throw authError(
          AUTH_ERROR.POLICY_DENIED,
          '知识操作必须显式指定 committeeId',
          { action },
        );
      }
    }

    // 组织授权评估
    // 注意：classification 为 null 时**不传 dataDomains 字段**（而不是传空数组）。
    // 空数组会被 fail-closed 判为「无法证明匹配」，导致只要授权声明了
    // dataDomains 就一律拒绝——那会让正常读取全部失效。
    const resource = domain === 'knowledge'
      ? {
        type: 'committee',
        id: committeeId,
        ...(classification ? { dataDomains: [classification] } : {}),
      }
      : { type: 'audit', id: committeeId ?? null };

    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action,
      resource,
    }, { now: now() });

    if (decision.outcome !== 'allow') {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        `知识授权拒绝：${action}（${decision.reasonCodes.join(',')}）`,
        { action, committeeId, decision },
      );
    }

    // Committee Scope 精确匹配：只保留属于目标委员会的 Mandate。
    // 跨委员会 Mandate 不参与知识授权（避免委员会A的授权被用于委员会B）。
    const committeeMandateIds = (decision.mandateIds ?? []).filter((mandateId) => {
      const mandate = snapshot.mandates.find((m) => m.mandate_id === mandateId);
      return mandate && mandate.committee_id === committeeId;
    });
    if (domain === 'knowledge' && committeeMandateIds.length === 0) {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        `没有属于委员会 ${committeeId} 的有效 Mandate`,
        { action, committeeId },
      );
    }

    // POC-11.1：来源级 / 项目级作用域（resourceScope.sourceIds / projectIds）
    //
    // 严格规则（见 ADR-067）：
    //   - 对 SOURCE_SCOPED_ACTIONS：必须命中**至少一条**显式声明非空 sourceIds 的 Mandate，
    //     且（若给了 sourceId）该来源在列表里。空/未声明 sourceIds 一律**不**算授权。
    //   - projectId 若给出：命中的 Mandate 的 projectIds 必须为空（不限）或包含它；
    //     但「有 projectId」**不能**代替 sourceIds。
    const scoped = requiresExplicitSourceScope(action);
    if (scoped || sourceId !== null || projectId !== null) {
      const scopes = committeeMandateIds.map((mandateId) => {
        const m = snapshot.mandates.find((x) => x.mandate_id === mandateId);
        if (!m) return { mandateId, sourceIds: [], projectIds: [] };
        let scope = {};
        try {
          scope = typeof m.resource_scope_json === 'string'
            ? JSON.parse(m.resource_scope_json)
            : (m.resourceScope ?? {});
        } catch { scope = {}; }
        return {
          mandateId,
          sourceIds: Array.isArray(scope.sourceIds) ? scope.sourceIds : [],
          projectIds: Array.isArray(scope.projectIds) ? scope.projectIds : [],
        };
      });

      const covering = scopes.filter((sc) => {
        if (scoped) {
          // 显式来源授权是硬要求
          if (sc.sourceIds.length === 0) return false;
          if (sourceId !== null && !sc.sourceIds.includes(sourceId)) return false;
        } else if (sourceId !== null && sc.sourceIds.length > 0 && !sc.sourceIds.includes(sourceId)) {
          return false;
        }
        if (projectId !== null && sc.projectIds.length > 0 && !sc.projectIds.includes(projectId)) return false;
        return true;
      });

      if (covering.length === 0) {
        throw authError(
          AUTH_ERROR.POLICY_DENIED,
          scoped && sourceId === null
            ? `知识动作 ${action} 需要显式来源授权（Mandate.resourceScope.sourceIds 为空不算授权）`
            : (sourceId !== null
              ? `来源 ${sourceId} 不在 Mandate 显式授权的 sourceIds 范围内`
              : `项目 ${projectId} 不在 Mandate 授权的 projectIds 范围内`),
          { action, committeeId, sourceId, projectId },
        );
      }
    }

    // 对象归属校验（若提供了 item）
    if (item) {
      // 归一化字段名：知识投影用 snake_case，公开 API 返回 camelCase。
      // 两者都可能传进来，这里统一成 checkScopeAccess 期望的 snake_case。
      const normalized = {
        kind: item.kind,
        owner_principal_id: item.owner_principal_id ?? item.ownerPrincipalId ?? null,
        committee_id: item.committee_id ?? item.committeeId ?? null,
        role_definition_id: item.role_definition_id ?? item.roleDefinitionId ?? null,
        classification: item.classification,
      };
      const scopeCheck = checkScopeAccess({ item: normalized, principalId, snapshot });
      if (!scopeCheck.allowed) {
        throw knowledgeError(
          scopeCheck.reasonCode,
          `对象归属校验失败：${scopeCheck.reason}`,
          { itemId: item.item_id ?? item.itemId },
        );
      }
      // 分类必须匹配（若指定）
      if (classification && normalized.classification !== classification) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.CLASSIFICATION_MISMATCH,
          `分类不匹配：期望 ${classification}，实际 ${item.classification}`,
          { itemId: item.item_id ?? item.itemId },
        );
      }
    }

    return {
      snapshot,
      decision,
      principalId,
      actorRef: `principal:${principalId}`,
    };
  }

  /**
   * 当前主体被显式授权的来源集合（来源级路由用）。
   *
   * 只返回「命中的 Mandate 里显式声明过的 sourceIds」的并集。
   * 没有任何显式来源授权的 Mandate → 返回空数组（不是「全部」）。
   */
  function allowedSourceIds({
    actorContext, action = 'knowledge.document.read', committeeId, classification = 'confidential',
  }) {
    const context = assertContext(actorContext);
    const snapshot = orgStore.readSnapshot();
    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action,
      // classification 必须传：Mandate 声明了 dataDomains 时缺该字段会被判为无法证明匹配
      resource: {
        type: 'committee',
        id: committeeId,
        ...(classification ? { dataDomains: [classification] } : {}),
      },
    }, { now: now() });
    if (decision.outcome !== 'allow') return [];
    if (decision.outcome !== 'allow') return [];
    const ids = new Set();
    for (const mandateId of (decision.mandateIds ?? []).filter((id) => {
      const m = snapshot.mandates.find((x) => x.mandate_id === id);
      return m && m.committee_id === committeeId;
    })) {
      const m = snapshot.mandates.find((x) => x.mandate_id === mandateId);
      if (!m) continue;
      let scope = {};
      try {
        scope = typeof m.resource_scope_json === 'string'
          ? JSON.parse(m.resource_scope_json)
          : (m.resourceScope ?? {});
      } catch { scope = {}; }
      if (Array.isArray(scope.sourceIds)) for (const sid of scope.sourceIds) ids.add(sid);
    }
    return [...ids].sort();
  }

  /** 便捷包装：授权后执行。 */
  function runAuthorized(input, fn) {
    return fn(authorize(input));
  }

  return Object.freeze({ authorize, runAuthorized, allowedSourceIds });
}

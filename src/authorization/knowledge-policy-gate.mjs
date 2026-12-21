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
  function authorize({ actorContext, action, committeeId, item = null, classification = null }) {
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

    // Committee Scope 精确匹配
    if (domain === 'knowledge') {
      for (const mandateId of decision.mandateIds ?? []) {
        const mandate = snapshot.mandates.find((m) => m.mandate_id === mandateId);
        if (mandate && mandate.committee_id !== committeeId) {
          throw authError(
            AUTH_ERROR.POLICY_DENIED,
            `命中的 Mandate ${mandateId} 属于委员会 ${mandate.committee_id}，不是 ${committeeId}`,
            { action, committeeId, mandateId },
          );
        }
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

  /** 便捷包装：授权后执行。 */
  function runAuthorized(input, fn) {
    return fn(authorize(input));
  }

  return Object.freeze({ authorize, runAuthorized });
}

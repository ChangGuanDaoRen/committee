// Governance Policy Gate（POC-05）。
//
// 职责：给治理写/读命令套上「可信身份 + 组织授权 + Committee Scope」三重检查。
//
// 关键约束（逐条对应任务书 §7）：
// 1. 必须用**本 Committee 实例绑定的** Authenticator 校验 ActorContext。
// 2. 必须用 readSnapshot() 取一致性快照。
// 3. 治理权限是**委员会范围内**的权限：目标对象必须属于 Mandate 的 committeeId。
// 4. 不接受调用者自报 actorRef / principalId。
// 5. 缺 committeeId、对象类型错误、Committee 不匹配一律 fail-closed。
//
// 这里复用 evaluateOrganizationPolicy，不另造一套身份或授权体系。

import { evaluateOrganizationPolicy } from './policy-evaluator.mjs';
import { authError, AUTH_ERROR } from './errors.mjs';
import { actionDomain } from './action-catalog.mjs';

/**
 * 创建 Governance Policy Gate。
 *
 * @param {object} deps
 * @param {object} deps.store Org Store
 * @param {function} deps.assertContext 本实例绑定的上下文校验
 * @param {function} [deps.now]
 */
export function createGovernancePolicyGate({ store, assertContext, now = () => Date.now() }) {
  /**
   * 评估一个治理动作。
   *
   * @param {object} input
   * @param {object} input.actorContext 可信身份上下文
   * @param {string} input.action 治理动作
   * @param {string} input.committeeId 目标对象所属委员会（必填）
   * @param {object} [input.resource] 额外资源描述
   * @returns {{snapshot, decision, principalId, actorRef}}
   */
  function authorize({ actorContext, action, committeeId, resource = null }) {
    // 1) 身份：必须由本实例认证器签发
    const context = assertContext(actorContext);

    // 2) 动作必须是 governance 域
    if (typeof action !== 'string' || actionDomain(action) !== 'governance') {
      throw authError(
        AUTH_ERROR.UNKNOWN_ACTION,
        `不是治理动作：${String(action)}`,
        { action },
      );
    }

    // 3) committeeId 必填：治理权限必须绑定具体委员会
    if (typeof committeeId !== 'string' || committeeId === '') {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        '治理操作必须显式指定 committeeId（不允许通过缺失委员会绕过范围匹配）',
        { action },
      );
    }

    // 4) 一致性快照
    const snapshot = store.readSnapshot();

    // 5) 委员会必须存在且 active
    const committee = snapshot.committees.find((c) => c.committee_id === committeeId);
    if (!committee) {
      throw authError(
        AUTH_ERROR.COMMITTEE_MISSING,
        `委员会不存在：${committeeId}`,
        { committeeId },
      );
    }
    if (committee.status !== 'active') {
      throw authError(
        AUTH_ERROR.COMMITTEE_INACTIVE,
        `委员会已归档：${committeeId}`,
        { committeeId },
      );
    }

    // 6) 组织授权评估
    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action,
      resource: {
        type: 'committee',
        id: committeeId,
        // 只在调用方显式提供 dataDomains 时才传（空数组会被 fail-closed 判为不匹配）
        ...(resource?.dataDomains && resource.dataDomains.length > 0
          ? { dataDomains: resource.dataDomains } : {}),
        ...(resource ?? {}),
      },
    }, { now: now() });

    if (decision.outcome !== 'allow') {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        `治理授权拒绝：${action}（${decision.reasonCodes.join(',')}）`,
        { action, committeeId, decision },
      );
    }

    // 7) Committee Scope 精确匹配：命中的 Mandate 必须都属于该委员会
    //    （evaluateOrganizationPolicy 已按 committeeId 之外的字段评估，
    //     这里再显式核对，防止未来评估逻辑变化导致跨委员会放行）
    for (const mandateId of decision.mandateIds ?? []) {
      const mandate = snapshot.mandates.find((m) => m.mandate_id === mandateId);
      if (!mandate) continue;
      if (mandate.committee_id !== committeeId) {
        throw authError(
          AUTH_ERROR.POLICY_DENIED,
          `命中的 Mandate ${mandateId} 属于委员会 ${mandate.committee_id}，不是 ${committeeId}`,
          { action, committeeId, mandateId },
        );
      }
    }

    return {
      snapshot,
      decision,
      principalId: context.principalId,
      actorRef: `principal:${context.principalId}`,
    };
  }

  /**
   * 便捷包装：先授权，再执行写操作。
   *
   * 写操作拿到的是 { snapshot, principalId, actorRef }，
   * 不允许它自己去读快照（否则又会出现「读两次」的竞态）。
   */
  function runAuthorized({ actorContext, action, committeeId, resource = null }, fn) {
    const ctx = authorize({ actorContext, action, committeeId, resource });
    return fn(ctx);
  }

  return Object.freeze({ authorize, runAuthorized });
}

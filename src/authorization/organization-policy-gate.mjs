// 组织命令门禁（POC-03）。
//
// 所有组织写命令必须经过本层：
// 1. 验证 ActorContext 可信有效；
// 2. 读一致性快照；
// 3. 计算组织授权（默认拒绝）；
// 4. 授权通过后才调用底层领域服务；
// 5. actorRef 由 ActorContext 派生，调用者不能自行传。
//
// 边界：本层防的是「调用方用参数伪造身份或绕过规则」。
// 同进程内有任意代码执行权的模块可以直接 import 底层服务绕过本层——
// 那属于进程内不可防御威胁，真正的隔离需要跨进程边界（后续 Runtime/Server）。

import { authError, AUTH_ERROR } from './errors.mjs';
import { assertTrustedActorContext, actorRefOf } from './actor-context.mjs';
import { evaluateOrganizationPolicy } from './policy-evaluator.mjs';
import { assertKnownAction } from './action-catalog.mjs';

/**
 * 包装组织服务为受保护命令入口。
 *
 * @param {object} deps
 * @param {object} deps.store
 * @param {object} deps.org 底层 createOrganizationService 的结果
 * @param {object} deps.auth createAuthorizationService 的结果
 * @param {function} deps.assertContext 验证上下文（注入，便于测试与未来替换）
 * @param {function} deps.now
 */
export function createAuthorizedOrganizationService({
  store, org, auth, assertContext = assertTrustedActorContext, now = () => Date.now(),
}) {
  /**
   * 统一门禁：验证上下文 → 读快照 → 评估 → 执行。
   *
   * @param {object} actorContext
   * @param {string} action
   * @param {object} resource
   * @param {function} run 实际执行（接收 { actorRef, snapshot }）
   */
  function guarded(actorContext, action, resource, run) {
    assertKnownAction(action);
    const context = assertContext(actorContext, { now: now() });
    const snapshot = store.readSnapshot();

    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context, action, resource,
    }, { now: now() });

    if (decision.outcome !== 'allow') {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        `组织授权拒绝：${action}（${decision.reasonCodes.join(', ')}）`,
        { decision, action, reasonCodes: decision.reasonCodes },
      );
    }

    const actorRef = actorRefOf(context);
    return run({ actorRef, snapshot, decision });
  }

  return Object.freeze({
    // ---------------- Principal ----------------
    registerPrincipal(actorContext, { principalId, kind, displayName }) {
      return guarded(actorContext, 'organization.principal.register', { type: 'principal', id: principalId }, ({ actorRef }) => (
        org.registerPrincipal({ principalId, kind, displayName, actorRef })
      ));
    },

    // ---------------- Committee ----------------
    createCommittee(actorContext, { committeeId, name, parentCommitteeId = null }) {
      return guarded(actorContext, 'organization.committee.create', { type: 'committee', id: committeeId ?? null }, ({ actorRef }) => (
        org.createCommittee({ committeeId, name, parentCommitteeId, actorRef })
      ));
    },

    changeCommitteeParent(actorContext, { committeeId, parentCommitteeId }) {
      return guarded(actorContext, 'organization.committee.reparent', { type: 'committee', id: committeeId }, ({ actorRef }) => (
        org.changeCommitteeParent({ committeeId, parentCommitteeId, actorRef })
      ));
    },

    archiveCommittee(actorContext, { committeeId, reason = null }) {
      return guarded(actorContext, 'organization.committee.archive', { type: 'committee', id: committeeId }, ({ actorRef }) => (
        org.archiveCommittee({ committeeId, reason, actorRef })
      ));
    },

    // ---------------- Membership ----------------
    grantMembership(actorContext, { membershipId, principalId, committeeId }) {
      return guarded(actorContext, 'organization.membership.grant', { type: 'membership', id: membershipId ?? null }, ({ actorRef }) => (
        org.grantMembership({ membershipId, principalId, committeeId, actorRef })
      ));
    },

    revokeMembership(actorContext, { membershipId, reason = null }) {
      return guarded(actorContext, 'organization.membership.revoke', { type: 'membership', id: membershipId }, ({ actorRef }) => (
        org.revokeMembership({ membershipId, reason, actorRef })
      ));
    },

    // ---------------- Role ----------------
    defineRole(actorContext, { roleDefinitionId, committeeId, name, scope = 'member', semanticKey = null }) {
      return guarded(actorContext, 'organization.role.define', { type: 'committee', id: committeeId }, ({ actorRef }) => (
        org.defineRole({ roleDefinitionId, committeeId, name, scope, semanticKey, actorRef })
      ));
    },

    assignRole(actorContext, { roleAssignmentId, membershipId, roleDefinitionId }) {
      return guarded(actorContext, 'organization.role.assign', { type: 'membership', id: membershipId }, ({ actorRef, snapshot }) => (
        // assignedBy 必须来自可信上下文，不接受调用者传参
        org.assignRole({
          roleAssignmentId,
          membershipId,
          roleDefinitionId,
          assignedBy: actorRefOf(actorContext),
          actorRef,
        })
      ));
    },

    revokeRoleAssignment(actorContext, { roleAssignmentId, reason = null }) {
      return guarded(actorContext, 'organization.role.revoke', { type: 'roleAssignment', id: roleAssignmentId }, ({ actorRef }) => (
        org.revokeRoleAssignment({ roleAssignmentId, reason, actorRef })
      ));
    },

    // ---------------- Authorization ----------------
    issueMandate(actorContext, mandateInput) {
      return guarded(actorContext, 'authorization.mandate.issue', { type: 'committee', id: mandateInput?.committeeId }, ({ actorRef }) => (
        auth.issueMandate({
          ...mandateInput,
          // issuerPrincipalId 强制来自可信上下文，忽略调用者传入值
          issuerPrincipalId: actorContext.principalId,
          actorRef,
        })
      ));
    },

    revokeMandate(actorContext, { mandateId, reason = null }) {
      return guarded(actorContext, 'authorization.mandate.revoke', { type: 'mandate', id: mandateId }, ({ actorRef }) => (
        auth.revokeMandate({ mandateId, reason, actorRef })
      ));
    },

    createDelegation(actorContext, delegationInput) {
      return guarded(actorContext, 'authorization.delegation.create', { type: 'mandate', id: delegationInput?.sourceMandateId }, ({ actorRef }) => (
        auth.createDelegation({
          ...delegationInput,
          // 委派人必须是当前身份，不能代别人委派
          delegatorPrincipalId: actorContext.principalId,
          actorRef,
        })
      ));
    },

    revokeDelegation(actorContext, { delegationId, reason = null }) {
      return guarded(actorContext, 'authorization.delegation.revoke', { type: 'delegation', id: delegationId }, ({ actorRef }) => (
        auth.revokeDelegation({ delegationId, reason, actorRef })
      ));
    },
  });
}

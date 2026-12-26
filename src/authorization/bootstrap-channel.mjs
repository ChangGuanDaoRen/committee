// Bootstrap 通道（POC-03）。
//
// 问题：组织授权需要 Mandate，而 Mandate 需要先有 Principal 与 Committee。
// 这是鸡生蛋。解决方式不能是「第一个调用者自动是 Root」——那等于开后门。
//
// 本阶段的方案（fail-closed）：
// - 只允许 test_only 模式使用；
// - 必须显式调用，不能由普通命令路径触发；
// - 只能完成「建立最小起点」所需的动作，且动作集合固定；
// - 每一步都写组织事件，带 bootstrap actorRef，可审计；
// - 生产模式该接口直接拒绝。
//
// 这是 POC 的合成起点，不是真实 Root Bootstrap。
// 真实 Root 初始化属于用户的治理意志，本阶段不实现。

import { authError, AUTH_ERROR } from './errors.mjs';

/** bootstrap 允许的动作（固定集合，不可扩展）。 */
export const BOOTSTRAP_ACTIONS = Object.freeze([
  'organization.principal.register',
  'organization.committee.create',
  'organization.membership.grant',
  'organization.role.define',
  'organization.role.assign',
  'authorization.mandate.issue',
]);

/**
 * 创建 bootstrap 通道。
 *
 * @param {object} deps { store, org, auth, mode }
 */
export function createBootstrapChannel({ store, org, auth, mode }) {
  const enabled = mode === 'test_only';

  function assertEnabled() {
    if (!enabled) {
      throw authError(
        AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
        'bootstrap 通道只在 test_only 模式可用；生产模式必须使用真实 Root 流程（本阶段未实现）',
      );
    }
  }

  /**
   * 建立最小合成起点。
   *
   * @param {object} input
   * @param {string} input.rootPrincipalId 合成 Root 的 principalId
   * @param {string} input.committeeName 合成委员会名
   * @returns {{ rootPrincipal, committeeId, membershipId, roleDefinitionId, roleAssignmentId, mandateId }}
   */
  function seedSyntheticOrganization({ rootPrincipalId = 'test-root', committeeName = '合成中央委员会' } = {}) {
    assertEnabled();
    const actorRef = 'bootstrap:test-only';

    const snap0 = store.readSnapshot();
    if (snap0.principals.length > 0) {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        'bootstrap 只能用于空组织；已有数据时必须走正常授权流程',
      );
    }

    // 1) 合成 Root Principal
    const rootEvent = org.registerPrincipal({
      principalId: rootPrincipalId,
      kind: 'user-root',
      displayName: `${rootPrincipalId}（合成，未认证）`,
      actorRef,
    });

    // 2) 合成中央委员会
    const committeeEvent = org.createCommittee({
      name: committeeName,
      parentCommitteeId: null,
      actorRef,
    });
    const committeeId = committeeEvent.payload.committeeId;

    // 3) Root 加入该委员会
    const membershipEvent = org.grantMembership({
      principalId: rootPrincipalId,
      committeeId,
      actorRef,
    });
    const membershipId = membershipEvent.payload.membershipId;

    // 4) 定义一个「主席」职务并任命给 Root
    const roleEvent = org.defineRole({
      committeeId,
      name: '主席',
      scope: 'leadership',
      semanticKey: 'committee.chair',
      actorRef,
    });
    const roleDefinitionId = roleEvent.payload.roleDefinitionId;

    const assignmentEvent = org.assignRole({
      membershipId,
      roleDefinitionId,
      assignedBy: actorRef,
      actorRef,
    });
    const roleAssignmentId = assignmentEvent.payload.roleAssignmentId;

    // 5) 给 Root 签发一条「治理授权」Mandate
    //    注意：这不是真实根权力，只是让 POC 能继续建立组织。
    const nowMs = Date.now();
    const mandateEvent = auth.issueMandate({
      issuerPrincipalId: rootPrincipalId,
      granteePrincipalId: rootPrincipalId,
      committeeId,
      membershipId,
      basisRoleAssignmentId: roleAssignmentId,
      actions: [
        'organization.principal.register',
        'organization.committee.create',
        'organization.committee.reparent',
        'organization.committee.archive',
        'organization.membership.grant',
        'organization.membership.revoke',
        'organization.role.define',
        'organization.role.assign',
        'organization.role.revoke',
        'authorization.mandate.issue',
        'authorization.mandate.revoke',
        'authorization.delegation.create',
        'authorization.delegation.revoke',
      ],
      toolIds: [],
      resourceScope: { resourceTypes: [], resourceIds: [], dataDomains: [] },
      constraints: {
        maxRisk: 'high',
        maxInvocationMs: 30000,
        maxOutputBytes: 1048576,
        networkAllowed: false,
      },
      validFrom: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 24 * 60 * 60 * 1000).toISOString(),
      delegable: true,
      maxDelegationDepth: 2,
      actorRef,
    });

    return {
      rootPrincipal: rootEvent.payload.principalId,
      committeeId,
      membershipId,
      roleDefinitionId,
      roleAssignmentId,
      mandateId: mandateEvent.payload.mandateId,
      actorRef,
    };
  }

  return Object.freeze({
    enabled,
    seedSyntheticOrganization,
  });
}

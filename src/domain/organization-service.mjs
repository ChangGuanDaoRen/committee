// 领域服务（POC-02）。
//
// 设计要点：
// 1. 所有业务写入都经过本文件，调用方不能绕过规则直接造事件。
// 2. 「读-判断-写」在同一个 SQLite 事务内完成，避免检查与写入之间被插队。
// 3. 一次业务操作可能产生多条事件（如级联撤销），统一用 appendEvents 原子提交。
// 4. 每个操作都记录 actorRef，但它只是责任追溯，不代表已通过身份认证。
// 5. 本阶段不做授权判断（那是 POC-03）。

import crypto from 'node:crypto';
import { domainError, ORG_ERROR } from './errors.mjs';
import { PRINCIPAL_KINDS, ROLE_SCOPES, validatePayload } from './events.mjs';
import {
  assertCanRegisterPrincipal,
  assertCanCreateCommittee,
  assertCanChangeParent,
  assertCanArchiveCommittee,
  assertCanGrantMembership,
  assertCanRevokeMembership,
  assertCanDefineRole,
  assertCanAssignRole,
  assertCanRevokeRoleAssignment,
  planCascadeRevocation,
  planCommitteeArchive,
  assertNoCycles,
  assertAssignmentImpliesActiveMembership,
  indexById,
  indexChildren,
  ancestorsOf,
  subtreeOf,
} from './invariants.mjs';

/** 生成带前缀的唯一 ID。测试可注入固定值。 */
export function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 创建组织领域服务。
 *
 * @param {object} store openOrgStore 返回的 store
 * @param {object} [options]
 * @param {function} [options.idFactory] 自定义 ID 生成（测试用）
 */
export function createOrganizationService(store, { idFactory = makeId } = {}) {
  /**
   * 原子一致性快照：投影与 revision 同属一个版本。
   *
   * 这是 POC-03 的关键修复。以前分成 snapshot() + revision() 两步读，
   * 中间若有人提交，就会用旧快照的判断结果配新 revision 提交，
   * 版本校验形同虚设（实测可产生「靠数据库唯一索引兜底」的假安全）。
   * 现在两者必须来自同一次读事务。
   */
  function readSnapshot() {
    return store.readSnapshot();
  }

  /** 兼容旧调用：只返回状态部分（不含 revision）。 */
  function snapshot() {
    const s = readSnapshot();
    return {
      principals: s.principals,
      committees: s.committees,
      memberships: s.memberships,
      roleDefinitions: s.roleDefinitions,
      roleAssignments: s.roleAssignments,
    };
  }

  // -------------------------------------------------------------------------
  // Principal
  // -------------------------------------------------------------------------

  function registerPrincipal({ principalId, kind, displayName, actorRef }) {
    if (!PRINCIPAL_KINDS.includes(kind)) {
      throw domainError(
        ORG_ERROR.INVALID_PRINCIPAL_KIND,
        `kind 必须是 ${PRINCIPAL_KINDS.join(' / ')} 之一，收到 ${String(kind)}`,
        { kind },
      );
    }
    const payload = validatePayload('PrincipalRegistered', { principalId, kind, displayName });
    // 用同一份快照做判断，并用它的 revision 提交：
    // 快照之后若有别人写入，这里的 expectedRevision 会冲突，而不是拿旧判断背书。
    const snap = readSnapshot();
    assertCanRegisterPrincipal(snap, payload);

    const result = store.appendEvents([{
      eventType: 'PrincipalRegistered',
      payload,
      actorRef,
      expectedRevision: snap.revision,
      idempotencyKey: `principal:${principalId}`,
    }]);
    return result.events[0];
  }

  function getPrincipal(principalId) {
    return indexById(snapshot().principals, 'principal_id').get(principalId) ?? null;
  }

  function listPrincipals() {
    return snapshot().principals;
  }

  // -------------------------------------------------------------------------
  // Committee
  // -------------------------------------------------------------------------

  function createCommittee({
    committeeId = idFactory('cmt'), name, parentCommitteeId = null, actorRef,
  }) {
    const payload = validatePayload('CommitteeCreated', { committeeId, name, parentCommitteeId });
    const snap = readSnapshot();
    assertCanCreateCommittee(snap, payload);

    const result = store.appendEvents([{
      eventType: 'CommitteeCreated',
      payload,
      actorRef,
      expectedRevision: snap.revision,
      idempotencyKey: `committee:${committeeId}`,
    }]);
    return result.events[0];
  }

  function changeCommitteeParent({ committeeId, parentCommitteeId, actorRef }) {
    const payload = validatePayload('CommitteeParentChanged', { committeeId, parentCommitteeId });
    const snap = readSnapshot();
    assertCanChangeParent(snap, payload);

    const result = store.appendEvents([{
      eventType: 'CommitteeParentChanged',
      payload,
      actorRef,
      expectedRevision: snap.revision,
      idempotencyKey: `committee-parent:${committeeId}:${payload.parentCommitteeId ?? 'root'}:${snap.revision}`,
    }]);
    return result.events[0];
  }

  /**
   * 归档委员会。
   *
   * 一次操作产生多条事件，顺序固定：
   * 1. 撤销该委员会下所有 active 职务任命
   * 2. 撤销该委员会下所有 active 成员关系
   * 3. 归档委员会本身
   *
   * 这个顺序保证任何时刻观察事件流都不会出现
   * 「委员会已归档但还有 active 成员/职务」的中间态。
   */
  function archiveCommittee({ committeeId, reason = null, actorRef }) {
    const snap = readSnapshot();
    assertCanArchiveCommittee(snap, { committeeId });

    const plan = planCommitteeArchive(snap, { committeeId });
    const events = [];

    for (const roleAssignmentId of plan.roleAssignmentIds) {
      events.push({
        eventType: 'RoleAssignmentRevoked',
        payload: { roleAssignmentId, ...(reason ? { reason: `committee_archived:${reason}` } : { reason: 'committee_archived' }) },
        actorRef,
      });
    }
    for (const membershipId of plan.membershipIds) {
      events.push({
        eventType: 'MembershipRevoked',
        payload: { membershipId, ...(reason ? { reason: `committee_archived:${reason}` } : { reason: 'committee_archived' }) },
        actorRef,
      });
    }
    events.push({
      eventType: 'CommitteeArchived',
      payload: { committeeId, ...(reason ? { reason } : {}) },
      actorRef,
    });

    // 整批共享一个基准版本；批内 eventId 自动生成
    const result = store.appendEvents(events.map((e, i) => ({
      ...e,
      expectedRevision: i === 0 ? snap.revision : null,
      idempotencyKey: `archive:${committeeId}:${i}`,
    })));

    return {
      committeeId,
      revokedRoleAssignments: plan.roleAssignmentIds,
      revokedMemberships: plan.membershipIds,
      events: result.events,
    };
  }

  function getCommittee(committeeId) {
    return indexById(snapshot().committees, 'committee_id').get(committeeId) ?? null;
  }

  function listCommittees() {
    return snapshot().committees;
  }

  /** 返回以 committeeId 为根的子树（含自己），结构为 { ...committee, children: [...] }。 */
  function getCommitteeTree(committeeId = null) {
    const snap = snapshot();
    const byId = indexById(snap.committees, 'committee_id');
    const children = indexChildren(snap.committees);

    // 不指定根时，从所有 active 顶级委员会出发
    const roots = committeeId === null
      ? snap.committees.filter((c) => c.parent_id === null).map((c) => c.committee_id)
      : [committeeId];

    const build = (id) => {
      const node = byId.get(id);
      if (!node) return null;
      return {
        ...node,
        children: (children.get(id) ?? [])
          .map((c) => build(c.committee_id))
          .filter(Boolean),
      };
    };
    const trees = roots.map(build).filter(Boolean);
    return committeeId === null ? trees : trees[0] ?? null;
  }

  /** 祖先链（从近到远）。 */
  function getCommitteeAncestors(committeeId) {
    const snap = snapshot();
    return ancestorsOf(indexById(snap.committees, 'committee_id'), committeeId);
  }

  /** 子树 ID 列表（含自己）。 */
  function getCommitteeSubtreeIds(committeeId) {
    const snap = snapshot();
    return subtreeOf(indexChildren(snap.committees), committeeId);
  }

  // -------------------------------------------------------------------------
  // Membership
  // -------------------------------------------------------------------------

  function grantMembership({
    membershipId = idFactory('mbs'), principalId, committeeId, actorRef,
  }) {
    const payload = validatePayload('MembershipGranted', { membershipId, principalId, committeeId });
    const snap = readSnapshot();
    assertCanGrantMembership(snap, payload);

    const result = store.appendEvents([{
      eventType: 'MembershipGranted',
      payload,
      actorRef,
      expectedRevision: snap.revision,
      idempotencyKey: `membership:${membershipId}`,
    }]);
    return result.events[0];
  }

  /**
   * 撤销成员资格（级联撤销其所有 active 职务）。
   *
   * 顺序固定：先撤职务，再撤成员资格。
   * 保证不变量「active RoleAssignment => active Membership」在任何时刻成立。
   */
  function revokeMembership({ membershipId, reason = null, actorRef }) {
    const snap = readSnapshot();
    assertCanRevokeMembership(snap, { membershipId });

    const plan = planCascadeRevocation(snap, { membershipId, reason });
    const events = plan.roleAssignmentIds.map((roleAssignmentId) => ({
      eventType: 'RoleAssignmentRevoked',
      payload: { roleAssignmentId, ...(reason ? { reason: `membership_revoked:${reason}` } : { reason: 'membership_revoked' }) },
      actorRef,
    }));
    events.push({
      eventType: 'MembershipRevoked',
      payload: { membershipId, ...(reason ? { reason } : {}) },
      actorRef,
    });

    const result = store.appendEvents(events.map((e, i) => ({
      ...e,
      expectedRevision: i === 0 ? snap.revision : null,
      idempotencyKey: `revoke-membership:${membershipId}:${i}`,
    })));

    return {
      membershipId,
      revokedRoleAssignments: plan.roleAssignmentIds,
      events: result.events,
    };
  }

  function getMembership(membershipId) {
    return indexById(snapshot().memberships, 'membership_id').get(membershipId) ?? null;
  }

  /** 某委员会当前 active 成员（Member 视图：Principal + Membership + 职务）。 */
  function listCommitteeMembers(committeeId) {
    const snap = snapshot();
    const principals = indexById(snap.principals, 'principal_id');
    const roles = indexById(snap.roleDefinitions, 'role_definition_id');

    return snap.memberships
      .filter((m) => m.committee_id === committeeId && m.status === 'active')
      .map((m) => {
        const principal = principals.get(m.principal_id) ?? null;
        const assignments = snap.roleAssignments.filter(
          (a) => a.membership_id === m.membership_id && a.status === 'active',
        );
        return {
          principalId: m.principal_id,
          displayName: principal?.display_name ?? null,
          kind: principal?.kind ?? null,
          membershipId: m.membership_id,
          grantedAt: m.granted_at,
          roles: assignments.map((a) => ({
            roleAssignmentId: a.role_assignment_id,
            roleDefinitionId: a.role_definition_id,
            name: roles.get(a.role_definition_id)?.name ?? null,
            scope: roles.get(a.role_definition_id)?.scope ?? null,
          })),
        };
      })
      .sort((a, b) => a.principalId.localeCompare(b.principalId));
  }

  /** 某 Principal 当前所在的委员会。 */
  function listPrincipalMemberships(principalId) {
    return snapshot().memberships.filter((m) => m.principal_id === principalId);
  }

  /** 某 Principal 在某委员会的全部成员历史（含已撤销）。 */
  function listMembershipHistory(principalId, committeeId) {
    return snapshot().memberships
      .filter((m) => m.principal_id === principalId && m.committee_id === committeeId)
      .sort((a, b) => a.granted_at.localeCompare(b.granted_at));
  }

  // -------------------------------------------------------------------------
  // Role
  // -------------------------------------------------------------------------

  function defineRole({
    roleDefinitionId = idFactory('role'), committeeId, name, scope = 'member', semanticKey = null, actorRef,
  }) {
    if (!ROLE_SCOPES.includes(scope)) {
      throw domainError(
        ORG_ERROR.ROLE_INVALID_SCOPE,
        `scope 必须是 ${ROLE_SCOPES.join(' / ')} 之一，收到 ${String(scope)}`,
        { scope },
      );
    }
    const payload = validatePayload('RoleDefined', {
      roleDefinitionId, committeeId, name, scope,
      ...(semanticKey ? { semanticKey } : {}),
    });
    const snap = readSnapshot();
    assertCanDefineRole(snap, payload);

    const result = store.appendEvents([{
      eventType: 'RoleDefined',
      payload,
      actorRef,
      expectedRevision: snap.revision,
      idempotencyKey: `role:${roleDefinitionId}`,
    }]);
    return result.events[0];
  }

  function assignRole({
    roleAssignmentId = idFactory('rasg'), membershipId, roleDefinitionId, assignedBy, actorRef,
  }) {
    const payload = validatePayload('RoleAssigned', {
      roleAssignmentId, membershipId, roleDefinitionId, assignedBy,
    });
    const snap = readSnapshot();
    assertCanAssignRole(snap, payload);

    const result = store.appendEvents([{
      eventType: 'RoleAssigned',
      payload,
      actorRef,
      expectedRevision: snap.revision,
      idempotencyKey: `role-assignment:${roleAssignmentId}`,
    }]);
    return result.events[0];
  }

  function revokeRoleAssignment({ roleAssignmentId, reason = null, actorRef }) {
    const snap = readSnapshot();
    assertCanRevokeRoleAssignment(snap, { roleAssignmentId });

    const payload = validatePayload('RoleAssignmentRevoked', {
      roleAssignmentId, ...(reason ? { reason } : {}),
    });
    const result = store.appendEvents([{
      eventType: 'RoleAssignmentRevoked',
      payload,
      actorRef,
      expectedRevision: snap.revision,
      idempotencyKey: `revoke-assignment:${roleAssignmentId}:${snap.revision}`,
    }]);
    return result.events[0];
  }

  function listRoleDefinitions(committeeId) {
    return snapshot().roleDefinitions.filter((r) => r.committee_id === committeeId);
  }

  function listRoleAssignments(membershipId) {
    return snapshot().roleAssignments.filter((a) => a.membership_id === membershipId);
  }

  /** 某 Principal 的跨委员会任职情况。 */
  function listPrincipalRoles(principalId) {
    const snap = snapshot();
    const memberships = snap.memberships.filter((m) => m.principal_id === principalId);
    const membershipIds = new Set(memberships.map((m) => m.membership_id));
    const roles = indexById(snap.roleDefinitions, 'role_definition_id');
    const committees = indexById(snap.committees, 'committee_id');
    const membershipById = indexById(memberships, 'membership_id');

    return snap.roleAssignments
      .filter((a) => membershipIds.has(a.membership_id))
      .map((a) => {
        const membership = membershipById.get(a.membership_id);
        return {
          roleAssignmentId: a.role_assignment_id,
          membershipId: a.membership_id,
          committeeId: membership?.committee_id ?? null,
          committeeName: committees.get(membership?.committee_id)?.name ?? null,
          roleName: roles.get(a.role_definition_id)?.name ?? null,
          scope: roles.get(a.role_definition_id)?.scope ?? null,
          status: a.status,
          assignedAt: a.assigned_at,
          revokedAt: a.revoked_at,
        };
      })
      .sort((a, b) => String(a.committeeId).localeCompare(String(b.committeeId)));
  }

  // -------------------------------------------------------------------------
  // 组织级查询与自检
  // -------------------------------------------------------------------------

  /** 组织概览（只读）。 */
  function getOrganizationOverview() {
    const snap = readSnapshot();
    return {
      revision: snap.revision,
      principals: snap.principals.length,
      committees: snap.committees.length,
      activeCommittees: snap.committees.filter((c) => c.status === 'active').length,
      activeMemberships: snap.memberships.filter((m) => m.status === 'active').length,
      roleDefinitions: snap.roleDefinitions.length,
      activeRoleAssignments: snap.roleAssignments.filter((a) => a.status === 'active').length,
      roots: snap.committees.filter((c) => c.parent_id === null).map((c) => c.committee_id),
    };
  }

  /**
   * 不变量自检：不写库，只检查当前投影是否满足组织规则。
   * 与 verifyProjectionConsistency（投影 vs 事件重放）互补：
   * 那个查「投影是否算错」，这个查「算出来的状态是否合法」。
   */
  function checkInvariants() {
    const snap = snapshot();
    const problems = [];

    try {
      assertNoCycles(snap.committees);
    } catch (error) {
      problems.push({ code: error.code, message: error.message });
    }
    try {
      assertAssignmentImpliesActiveMembership(snap.roleAssignments, snap.memberships);
    } catch (error) {
      problems.push({ code: error.code, message: error.message });
    }

    // 归档委员会不应有 active 成员
    for (const c of snap.committees.filter((x) => x.status === 'archived')) {
      const activeMembers = snap.memberships.filter(
        (m) => m.committee_id === c.committee_id && m.status === 'active',
      );
      if (activeMembers.length > 0) {
        problems.push({
          code: 'INV_ARCHIVED_HAS_ACTIVE_MEMBERS',
          message: `归档委员会 ${c.committee_id} 仍有 ${activeMembers.length} 个 active 成员`,
        });
      }
    }

    // 最多一个 active 顶级委员会
    const activeRoots = snap.committees.filter((c) => c.parent_id === null && c.status === 'active');
    if (activeRoots.length > 1) {
      problems.push({
        code: 'INV_MULTIPLE_ACTIVE_ROOTS',
        message: `存在 ${activeRoots.length} 个 active 顶级委员会`,
      });
    }

    // 最多一个 user-root
    const roots = snap.principals.filter((p) => p.kind === 'user-root');
    if (roots.length > 1) {
      problems.push({
        code: 'INV_MULTIPLE_USER_ROOT',
        message: `存在 ${roots.length} 个 user-root 类型 Principal`,
      });
    }

    return { ok: problems.length === 0, problems };
  }

  return {
    // Principal
    registerPrincipal,
    getPrincipal,
    listPrincipals,
    // Committee
    createCommittee,
    changeCommitteeParent,
    archiveCommittee,
    getCommittee,
    listCommittees,
    getCommitteeTree,
    getCommitteeAncestors,
    getCommitteeSubtreeIds,
    // Membership
    grantMembership,
    revokeMembership,
    getMembership,
    listCommitteeMembers,
    listPrincipalMemberships,
    listMembershipHistory,
    // Role
    defineRole,
    assignRole,
    revokeRoleAssignment,
    listRoleDefinitions,
    listRoleAssignments,
    listPrincipalRoles,
    // Organization
    getOrganizationOverview,
    checkInvariants,
    snapshot,
  };
}

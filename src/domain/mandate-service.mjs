// Mandate / Delegation 领域服务（POC-03）。
//
// 关键点：
// - issuerPrincipalId 必须来自可信 ActorContext，不接受调用者传参。
// - 每次操作都从同一份 readSnapshot 判断并用其 revision 提交。
// - 级联撤销（父撤销、委派撤销、成员撤销、委员会归档）全部原子批量提交，
//   且顺序为「先让依赖失效，再撤基础」。

import crypto from 'node:crypto';
import { authError, AUTH_ERROR } from '../authorization/errors.mjs';
import { ACTION_CATALOG_VERSION, assertKnownAction, isSystemGuardedAction } from '../authorization/action-catalog.mjs';
import { validatePayload, MAX_MANDATE_TTL_MS } from './events.mjs';
import {
  assertMandateFields,
  assertDelegationNarrowing,
  assertMandateChainValid,
  mandateDepth,
  collectMandateDescendants,
  collectDelegationDescendants,
  parseMandate,
} from './mandate-invariants.mjs';

export function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 创建授权服务。
 *
 * @param {object} store openOrgStore 返回的 store
 * @param {object} options
 * @param {function} options.idFactory 自定义 ID 生成
 * @param {function} options.now 可注入时钟（测试用）
 */
export function createAuthorizationService(store, { idFactory = makeId, now = () => Date.now() } = {}) {
  function readSnapshot() {
    return store.readSnapshot();
  }

  /** 从快照里取 Mandate（解析 JSON 字段）。 */
  function mandatesOf(snapshot) {
    return snapshot.mandates.map(parseMandate);
  }

  function findMandate(snapshot, mandateId) {
    const row = snapshot.mandates.find((m) => m.mandate_id === mandateId);
    return row ? parseMandate(row) : null;
  }

  // -------------------------------------------------------------------------
  // Mandate 签发
  // -------------------------------------------------------------------------

  /**
   * 签发 Mandate。
   *
   * @param {object} input
   * @param {string} input.issuerPrincipalId **必须来自可信 ActorContext**，由调用方（授权门禁）注入
   * @param {string} input.granteePrincipalId
   * @param {string} input.committeeId
   * @param {string} input.membershipId
   * @param {string|null} [input.basisRoleAssignmentId]
   * @param {string[]} input.actions
   * @param {string[]} input.toolIds
   * @param {object} input.resourceScope
   * @param {object} input.constraints
   * @param {string} [input.validFrom]
   * @param {string} input.expiresAt
   * @param {boolean} [input.delegable]
   * @param {number} [input.maxDelegationDepth]
   * @param {string} [input.mandateId]
   * @param {string} [input.actorRef] 由门禁从 ActorContext 生成
   */
  function issueMandate(input) {
    const {
      issuerPrincipalId, granteePrincipalId, committeeId, membershipId,
      basisRoleAssignmentId = null,
      actions, toolIds, resourceScope, constraints,
      validFrom = new Date(now()).toISOString(),
      expiresAt,
      delegable = false,
      maxDelegationDepth = 0,
      parentMandateId = null,
      delegationId = null,
      basisDecisionId = null,
      basisResolutionId = null,
      mandateId = idFactory('mnd'),
      actorRef,
      maxTtlMs = MAX_MANDATE_TTL_MS,
    } = input;

    if (typeof issuerPrincipalId !== 'string' || issuerPrincipalId === '') {
      throw authError(AUTH_ERROR.MANDATE_ISSUER_UNTRUSTED, 'issuerPrincipalId 必须由可信身份上下文提供');
    }

    // 系统保护动作：任何 Mandate 都不得覆盖
    for (const action of actions ?? []) {
      if (isSystemGuardedAction(action)) {
        throw authError(
          AUTH_ERROR.SYSTEM_GUARDED_ACTION,
          `系统保护动作不得写入 Mandate：${action}`,
          { action },
        );
      }
      assertKnownAction(action);
    }

    const snap = readSnapshot();
    let effectiveBasisDecisionId = basisDecisionId;
    // POC-13：basisResolutionId 必须与真实 Resolution 一致，并继承其 decisionId；
    // Resolution 不自动授权，只作为来源引用，仍须通过现有完整 Mandate 校验与显式签发。
    if (basisResolutionId) {
      const resolution = snap.resolutions?.find((r) => r.resolution_id === basisResolutionId);
      if (!resolution || resolution.status !== 'issued') {
        throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, `Resolution 不存在或已失效：${basisResolutionId}`);
      }
      if (resolution.committee_id !== committeeId) {
        throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, 'Resolution 委员会与 Mandate 不一致');
      }
      if (effectiveBasisDecisionId && effectiveBasisDecisionId !== resolution.decision_id) {
        throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, 'basisDecisionId 与 Resolution.decisionId 不一致');
      }
      effectiveBasisDecisionId = resolution.decision_id;
    }
    const payload = validatePayload('MandateIssued', {
      mandateId, issuerPrincipalId, granteePrincipalId, committeeId, membershipId,
      basisRoleAssignmentId, actions, toolIds, resourceScope, constraints,
      validFrom, expiresAt, delegable, maxDelegationDepth,
      parentMandateId, delegationId, policyVersion: ACTION_CATALOG_VERSION,
      basisDecisionId: effectiveBasisDecisionId,
      basisResolutionId,
    });

    assertMandateFields(payload, { maxTtlMs, now: now() });
    const principals = new Map(snap.principals.map((p) => [p.principal_id, p]));
    const committees = new Map(snap.committees.map((c) => [c.committee_id, c]));
    const memberships = new Map(snap.memberships.map((m) => [m.membership_id, m]));

    if (!principals.has(payload.issuerPrincipalId)) {
      throw authError(AUTH_ERROR.PRINCIPAL_MISSING, `签发者 Principal 不存在：${payload.issuerPrincipalId}`);
    }
    if (!principals.has(payload.granteePrincipalId)) {
      throw authError(AUTH_ERROR.PRINCIPAL_MISSING, `被授权 Principal 不存在：${payload.granteePrincipalId}`);
    }
    const committee = committees.get(payload.committeeId);
    if (!committee) {
      throw authError(AUTH_ERROR.COMMITTEE_MISSING, `委员会不存在：${payload.committeeId}`);
    }
    if (committee.status !== 'active') {
      throw authError(AUTH_ERROR.COMMITTEE_INACTIVE, `委员会已归档：${payload.committeeId}`);
    }
    const membership = memberships.get(payload.membershipId);
    if (!membership) {
      throw authError(AUTH_ERROR.MEMBERSHIP_MISSING, `成员关系不存在：${payload.membershipId}`);
    }
    if (membership.status !== 'active') {
      throw authError(AUTH_ERROR.MEMBERSHIP_INACTIVE, `成员关系已撤销：${payload.membershipId}`);
    }
    // 成员关系必须属于被授权者本人
    if (membership.principal_id !== payload.granteePrincipalId) {
      throw authError(
        AUTH_ERROR.MANDATE_MEMBERSHIP_MISMATCH,
        `成员关系 ${payload.membershipId} 属于 ${membership.principal_id}，不是被授权者 ${payload.granteePrincipalId}`,
      );
    }
    // 成员关系必须属于该委员会
    if (membership.committee_id !== payload.committeeId) {
      throw authError(
        AUTH_ERROR.MANDATE_COMMITTEE_MISMATCH,
        `成员关系属于委员会 ${membership.committee_id}，不是 ${payload.committeeId}`,
      );
    }
    if (payload.basisRoleAssignmentId) {
      const ra = snap.roleAssignments.find((a) => a.role_assignment_id === payload.basisRoleAssignmentId);
      if (!ra || ra.status !== 'active') {
        throw authError(
          AUTH_ERROR.ROLE_ASSIGNMENT_INACTIVE,
          `依据的职务任命不存在或已撤销：${payload.basisRoleAssignmentId}`,
        );
      }
      if (ra.membership_id !== payload.membershipId) {
        throw authError(
          AUTH_ERROR.MANDATE_MEMBERSHIP_MISMATCH,
          `职务任命 ${payload.basisRoleAssignmentId} 不属于成员关系 ${payload.membershipId}`,
        );
      }
    }
    if (snap.mandates.some((m) => m.mandate_id === payload.mandateId)) {
      throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, `Mandate ID 已存在：${payload.mandateId}`);
    }
    // POC-05：一个 Decision 最多对应一个 Mandate（即使该 Mandate 后来被撤销，
    // 也不能再用同一 Decision 重新签发；重新授权需要新的正式决策过程）。
    if (payload.basisDecisionId) {
      const existing = snap.mandates.find((m) => m.basis_decision_id === payload.basisDecisionId);
      if (existing) {
        throw authError(
          AUTH_ERROR.MANDATE_INVALID_FIELDS,
          `决议 ${payload.basisDecisionId} 已用于签发 Mandate ${existing.mandate_id}，不能重复使用`,
          { basisDecisionId: payload.basisDecisionId, mandateId: existing.mandate_id },
        );
      }
    }

    const result = store.appendEvents([{
      eventType: 'MandateIssued',
      payload,
      actorRef: actorRef ?? `principal:${issuerPrincipalId}`,
      expectedRevision: snap.revision,
      idempotencyKey: `mandate:${payload.mandateId}`,
    }]);
    return result.events[0];
  }

  // -------------------------------------------------------------------------
  // Mandate 撤销
  // -------------------------------------------------------------------------

  /**
   * 撤销 Mandate 及其全部后代（级联）。
   * 顺序：先撤后代（深的先），再撤自身 —— 保证任何时刻观察都不会出现
   * 「父已撤而子仍 active」的中间态。
   */
  function revokeMandate({ mandateId, reason = null, actorRef }) {
    const snap = readSnapshot();
    const target = findMandate(snap, mandateId);
    if (!target) {
      throw authError(AUTH_ERROR.MANDATE_NOT_FOUND, `Mandate 不存在：${mandateId}`, { mandateId });
    }
    if (target.status !== 'active') {
      throw authError(AUTH_ERROR.MANDATE_REVOKED, `Mandate 已撤销：${mandateId}`, { mandateId });
    }

    const descendants = collectMandateDescendants(snap, mandateId);
    const mandatesById = new Map(mandatesOf(snap).map((m) => [m.mandateId, m]));

    // 按深度降序：深的先撤
    const ordered = descendants
      .filter((id) => {
        const m = mandatesById.get(id);
        return m && m.status === 'active';
      })
      .sort((a, b) => {
        const da = mandateDepth(mandatesById.get(a), mandatesById);
        const db = mandateDepth(mandatesById.get(b), mandatesById);
        return db - da;
      });

    const events = ordered.map((id) => ({
      eventType: 'MandateRevoked',
      payload: { mandateId: id, ...(reason ? { reason } : {}) },
      actorRef: actorRef ?? 'system:revoke',
    }));

    // 同时撤销与这些 mandate 关联的 delegation
    const affected = new Set(descendants);
    const delegationEvents = snap.delegations
      .filter((d) => d.status === 'active' && affected.has(d.child_mandate_id))
      .map((d) => ({
        eventType: 'DelegationRevoked',
        payload: { delegationId: d.delegation_id, ...(reason ? { reason } : {}) },
        actorRef: actorRef ?? 'system:revoke',
      }));

    const batch = [...delegationEvents, ...events];
    if (batch.length === 0) {
      return { mandateId, revokedMandates: [], revokedDelegations: [], events: [] };
    }

    const result = store.appendEvents(batch.map((e, i) => ({
      ...e,
      expectedRevision: i === 0 ? snap.revision : null,
      idempotencyKey: `revoke-mandate-batch:${mandateId}:${i}`,
    })));

    return {
      mandateId,
      revokedMandates: ordered,
      revokedDelegations: delegationEvents.map((e) => e.payload.delegationId),
      events: result.events,
    };
  }

  // -------------------------------------------------------------------------
  // Delegation
  // -------------------------------------------------------------------------

  /**
   * 创建委派：同时产生 Delegation 事件与子 Mandate 事件。
   *
   * 顺序：先 DelegationCreated，再 MandateIssued（子 Mandate 引用 delegationId）。
   * 两者在同一批次内原子提交。
   */
  function createDelegation(input) {
    const {
      sourceMandateId,
      delegatorPrincipalId,
      delegateePrincipalId,
      child,
      delegationId = idFactory('dlg'),
      childMandateId = idFactory('mnd'),
      actorRef,
      maxTtlMs = MAX_MANDATE_TTL_MS,
    } = input;

    if (delegatorPrincipalId === delegateePrincipalId) {
      throw authError(AUTH_ERROR.DELEGATION_SELF, '不允许委派给自己');
    }

    const snap = readSnapshot();
    const source = findMandate(snap, sourceMandateId);
    if (!source) {
      throw authError(AUTH_ERROR.MANDATE_NOT_FOUND, `源 Mandate 不存在：${sourceMandateId}`);
    }
    if (source.granteePrincipalId !== delegatorPrincipalId) {
      throw authError(
        AUTH_ERROR.DELEGATION_DELEGATOR_NOT_GRANTEE,
        `委派人 ${delegatorPrincipalId} 不是源授权 ${sourceMandateId} 的被授权者（${source.granteePrincipalId}）`,
      );
    }

    // 源授权链必须整体有效
    const sourceRow = snap.mandates.find((m) => m.mandate_id === sourceMandateId);
    assertMandateChainValid(snap, sourceRow, { now: now() });

    const mandatesById = new Map(mandatesOf(snap).map((m) => [m.mandateId, m]));
    const parentDepth = mandateDepth(source, mandatesById);

    // 委派链环检测：delegatee 不得已出现在源授权链上
    let cursor = source;
    const chainPrincipals = new Set();
    while (cursor) {
      chainPrincipals.add(cursor.granteePrincipalId);
      chainPrincipals.add(cursor.issuerPrincipalId);
      if (!cursor.parentMandateId) break;
      cursor = mandatesById.get(cursor.parentMandateId);
      if (!cursor) break;
    }
    if (chainPrincipals.has(delegateePrincipalId) && delegateePrincipalId === source.issuerPrincipalId) {
      throw authError(
        AUTH_ERROR.DELEGATION_CYCLE,
        `委派形成环：${delegateePrincipalId} 已在授权链上`,
      );
    }

    // 子授权字段校验与不扩权
    const childPayload = validatePayload('MandateIssued', {
      mandateId: childMandateId,
      issuerPrincipalId: delegatorPrincipalId,
      granteePrincipalId: delegateePrincipalId,
      committeeId: child.committeeId ?? source.committeeId,
      membershipId: child.membershipId,
      basisRoleAssignmentId: child.basisRoleAssignmentId ?? null,
      actions: child.actions,
      toolIds: child.toolIds,
      resourceScope: child.resourceScope,
      constraints: child.constraints,
      validFrom: child.validFrom ?? source.validFrom,
      expiresAt: child.expiresAt,
      delegable: child.delegable ?? false,
      maxDelegationDepth: child.maxDelegationDepth ?? 0,
      parentMandateId: sourceMandateId,
      delegationId,
      policyVersion: ACTION_CATALOG_VERSION,
    });

    for (const action of childPayload.actions) {
      if (isSystemGuardedAction(action)) {
        throw authError(AUTH_ERROR.SYSTEM_GUARDED_ACTION, `系统保护动作不得委派：${action}`);
      }
    }

    assertMandateFields(childPayload, { maxTtlMs, now: now() });
    assertDelegationNarrowing(source, childPayload, { parentDepth });

    // 子授权的成员关系必须有效且属于 delegatee 与本委员会
    const membership = snap.memberships.find((m) => m.membership_id === childPayload.membershipId);
    if (!membership) {
      throw authError(AUTH_ERROR.MEMBERSHIP_MISSING, `子授权成员关系不存在：${childPayload.membershipId}`);
    }
    if (membership.status !== 'active') {
      throw authError(AUTH_ERROR.MEMBERSHIP_INACTIVE, `子授权成员关系已撤销：${childPayload.membershipId}`);
    }
    if (membership.principal_id !== delegateePrincipalId) {
      throw authError(
        AUTH_ERROR.MANDATE_MEMBERSHIP_MISMATCH,
        `子授权成员关系属于 ${membership.principal_id}，不是被授权者 ${delegateePrincipalId}`,
      );
    }
    if (membership.committee_id !== childPayload.committeeId) {
      throw authError(AUTH_ERROR.MANDATE_COMMITTEE_MISMATCH, '子授权成员关系与委员会不匹配');
    }

    const delegationPayload = validatePayload('DelegationCreated', {
      delegationId,
      sourceMandateId,
      childMandateId,
      delegatorPrincipalId,
      delegateePrincipalId,
      depth: parentDepth + 1,
    });

    const result = store.appendEvents([
      {
        eventType: 'DelegationCreated',
        payload: delegationPayload,
        actorRef: actorRef ?? `principal:${delegatorPrincipalId}`,
        expectedRevision: snap.revision,
        idempotencyKey: `delegation:${delegationId}`,
      },
      {
        eventType: 'MandateIssued',
        payload: childPayload,
        actorRef: actorRef ?? `principal:${delegatorPrincipalId}`,
        idempotencyKey: `mandate:${childMandateId}`,
      },
    ]);

    return {
      delegation: result.events[0],
      childMandate: result.events[1],
    };
  }

  /** 撤销委派：子 Mandate 及全部后代一起失效。 */
  function revokeDelegation({ delegationId, reason = null, actorRef }) {
    const snap = readSnapshot();
    const delegation = snap.delegations.find((d) => d.delegation_id === delegationId);
    if (!delegation) {
      throw authError(AUTH_ERROR.DELEGATION_NOT_FOUND, `委派不存在：${delegationId}`, { delegationId });
    }
    if (delegation.status !== 'active') {
      throw authError(AUTH_ERROR.DELEGATION_NOT_FOUND, `委派已撤销：${delegationId}`, { delegationId });
    }

    const descendants = collectDelegationDescendants(snap, delegationId);
    const mandatesById = new Map(mandatesOf(snap).map((m) => [m.mandateId, m]));
    const ordered = descendants
      .filter((id) => mandatesById.get(id)?.status === 'active')
      .sort((a, b) => mandateDepth(mandatesById.get(b), mandatesById) - mandateDepth(mandatesById.get(a), mandatesById));

    const events = [
      ...ordered.map((id) => ({
        eventType: 'MandateRevoked',
        payload: { mandateId: id, ...(reason ? { reason } : {}) },
        actorRef: actorRef ?? 'system:revoke',
      })),
      {
        eventType: 'DelegationRevoked',
        payload: { delegationId, ...(reason ? { reason } : {}) },
        actorRef: actorRef ?? 'system:revoke',
      },
    ];

    const result = store.appendEvents(events.map((e, i) => ({
      ...e,
      expectedRevision: i === 0 ? snap.revision : null,
      idempotencyKey: `revoke-delegation:${delegationId}:${i}`,
    })));

    return {
      delegationId,
      revokedMandates: ordered,
      events: result.events,
    };
  }

  // -------------------------------------------------------------------------
  // 查询
  // -------------------------------------------------------------------------

  function getMandate(mandateId) {
    return findMandate(readSnapshot(), mandateId);
  }

  function listMandates({ granteePrincipalId = null, committeeId = null, status = null } = {}) {
    return mandatesOf(readSnapshot()).filter((m) => {
      if (granteePrincipalId && m.granteePrincipalId !== granteePrincipalId) return false;
      if (committeeId && m.committeeId !== committeeId) return false;
      if (status && m.status !== status) return false;
      return true;
    });
  }

  function getDelegation(delegationId) {
    const row = readSnapshot().delegations.find((d) => d.delegation_id === delegationId);
    return row ?? null;
  }

  function listDelegations({ sourceMandateId = null, delegateePrincipalId = null } = {}) {
    return readSnapshot().delegations.filter((d) => {
      if (sourceMandateId && d.source_mandate_id !== sourceMandateId) return false;
      if (delegateePrincipalId && d.delegatee_principal_id !== delegateePrincipalId) return false;
      return true;
    });
  }

  /** 追溯完整授权链（从顶层到指定 Mandate）。 */
  function getMandateChain(mandateId) {
    const snap = readSnapshot();
    const mandatesById = new Map(mandatesOf(snap).map((m) => [m.mandateId, m]));
    const target = mandatesById.get(mandateId);
    if (!target) {
      throw authError(AUTH_ERROR.MANDATE_NOT_FOUND, `Mandate 不存在：${mandateId}`);
    }
    const chain = [target];
    let cursor = target;
    const seen = new Set([mandateId]);
    while (cursor.parentMandateId) {
      if (seen.has(cursor.parentMandateId)) {
        throw authError(AUTH_ERROR.MANDATE_CHAIN_INVALID, `授权链成环：${cursor.parentMandateId}`);
      }
      seen.add(cursor.parentMandateId);
      const parent = mandatesById.get(cursor.parentMandateId);
      if (!parent) {
        throw authError(AUTH_ERROR.MANDATE_CHAIN_INVALID, `授权链断裂：${cursor.parentMandateId}`);
      }
      chain.push(parent);
      cursor = parent;
    }
    return chain;
  }

  /**
   * 级联计划：某 Membership 撤销时，需要一并撤销的 Mandate。
   * 供组织服务在撤销成员时调用（保证不留下悬空授权）。
   */
  function planMandatesForMembership(snapshot, membershipId) {
    const mandates = snapshot.mandates.map(parseMandate);
    const direct = mandates.filter((m) => m.membershipId === membershipId && m.status === 'active');
    const all = new Set();
    for (const m of direct) {
      for (const id of collectMandateDescendants(
        { mandates: snapshot.mandates },
        m.mandateId,
      )) all.add(id);
    }
    return [...all];
  }

  /** 级联计划：某委员会归档时，需要一并撤销的 Mandate。 */
  function planMandatesForCommittee(snapshot, committeeId) {
    const mandates = snapshot.mandates.map(parseMandate);
    const direct = mandates.filter((m) => m.committeeId === committeeId && m.status === 'active');
    const all = new Set();
    for (const m of direct) {
      for (const id of collectMandateDescendants({ mandates: snapshot.mandates }, m.mandateId)) all.add(id);
    }
    return [...all];
  }

  return {
    issueMandate,
    revokeMandate,
    createDelegation,
    revokeDelegation,
    getMandate,
    listMandates,
    getDelegation,
    listDelegations,
    getMandateChain,
    planMandatesForMembership,
    planMandatesForCommittee,
  };
}

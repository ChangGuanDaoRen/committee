// Mandate / Delegation 不变量（POC-03）。
//
// 核心原则：Role 不是权限，Mandate 才是授权事实；Delegation 只能收窄，不能扩权。
// 所有函数是纯函数：只读快照，不写库。

import { authError, AUTH_ERROR } from '../authorization/errors.mjs';
import { isKnownAction } from '../authorization/action-catalog.mjs';

export const RISK_ORDER = Object.freeze({ low: 1, medium: 2, high: 3 });

export function riskRank(level) {
  return RISK_ORDER[level] ?? Number.POSITIVE_INFINITY;
}

/** 解析投影行里的 JSON 字段。 */
export function parseMandate(row) {
  return {
    mandateId: row.mandate_id,
    issuerPrincipalId: row.issuer_principal_id,
    granteePrincipalId: row.grantee_principal_id,
    committeeId: row.committee_id,
    membershipId: row.membership_id,
    basisRoleAssignmentId: row.basis_role_assignment_id,
    actions: JSON.parse(row.actions_json),
    toolIds: JSON.parse(row.tool_ids_json),
    resourceScope: JSON.parse(row.resource_scope_json),
    constraints: JSON.parse(row.constraints_json),
    validFrom: row.valid_from,
    expiresAt: row.expires_at,
    delegable: row.delegable === 1,
    maxDelegationDepth: row.max_delegation_depth,
    parentMandateId: row.parent_mandate_id,
    delegationId: row.delegation_id,
    policyVersion: row.policy_version,
    status: row.status,
    issuedAt: row.issued_at,
    revokedAt: row.revoked_at,
  };
}

/** 计算授权链深度（顶层 = 0）。用迭代防深链爆栈，并检测环。 */
export function mandateDepth(mandate, mandatesById) {
  let depth = 0;
  const seen = new Set([mandate.mandateId]);
  let cursor = mandate.parentMandateId;
  while (cursor !== null && cursor !== undefined) {
    if (seen.has(cursor)) {
      throw authError(AUTH_ERROR.MANDATE_CHAIN_INVALID, `授权链成环：${cursor}`, { mandateId: mandate.mandateId });
    }
    seen.add(cursor);
    const parent = mandatesById.get(cursor);
    if (!parent) {
      throw authError(
        AUTH_ERROR.MANDATE_CHAIN_INVALID,
        `授权链断裂：找不到父 Mandate ${cursor}`,
        { mandateId: mandate.mandateId, missingParent: cursor },
      );
    }
    depth += 1;
    cursor = parent.parentMandateId;
  }
  return depth;
}

/**
 * 校验整条授权链都有效（未撤销、未过期、绑定关系仍成立）。
 * 返回链上所有 Mandate（从顶层到自身），便于审计与指纹。
 */
export function assertMandateChainValid(snapshot, mandate, { now = Date.now() } = {}) {
  const mandatesById = new Map(snapshot.mandates.map((m) => [m.mandate_id, m]));
  const membershipsById = new Map(snapshot.memberships.map((m) => [m.membership_id, m]));
  const committeesById = new Map(snapshot.committees.map((c) => [c.committee_id, c]));
  const assignmentsById = new Map(snapshot.roleAssignments.map((a) => [a.role_assignment_id, a]));

  const chain = [];
  const seen = new Set();
  let cursor = mandate;

  while (cursor) {
    const id = cursor.mandate_id ?? cursor.mandateId;
    if (seen.has(id)) {
      throw authError(AUTH_ERROR.MANDATE_CHAIN_INVALID, `授权链成环：${id}`, { mandateId: id });
    }
    seen.add(id);
    chain.push(cursor);

    if (cursor.status !== 'active') {
      throw authError(AUTH_ERROR.MANDATE_REVOKED, `授权已撤销：${id}`, { mandateId: id });
    }
    const expiresAt = Date.parse(cursor.expires_at);
    const validFrom = Date.parse(cursor.valid_from);
    if (!Number.isFinite(validFrom) || !Number.isFinite(expiresAt)) {
      throw authError(AUTH_ERROR.MANDATE_INVALID_DURATION, `授权有效期损坏：${id}`, { mandateId: id });
    }
    if (expiresAt <= now) {
      throw authError(AUTH_ERROR.MANDATE_EXPIRED, `授权已过期：${id}`, { mandateId: id });
    }
    if (validFrom > now) {
      throw authError(AUTH_ERROR.MANDATE_NOT_YET_VALID, `授权尚未生效：${id}`, { mandateId: id });
    }

    // 绑定关系仍成立
    const membership = membershipsById.get(cursor.membership_id);
    if (!membership || membership.status !== 'active') {
      throw authError(
        AUTH_ERROR.MANDATE_CHAIN_INVALID,
        `授权绑定的成员关系已失效：${cursor.membership_id}`,
        { mandateId: id, membershipId: cursor.membership_id },
      );
    }
    const committee = committeesById.get(cursor.committee_id);
    if (!committee || committee.status !== 'active') {
      throw authError(
        AUTH_ERROR.MANDATE_CHAIN_INVALID,
        `授权所属委员会已归档或不存在：${cursor.committee_id}`,
        { mandateId: id, committeeId: cursor.committee_id },
      );
    }
    if (cursor.basis_role_assignment_id) {
      const ra = assignmentsById.get(cursor.basis_role_assignment_id);
      if (!ra || ra.status !== 'active') {
        throw authError(
          AUTH_ERROR.ROLE_ASSIGNMENT_INACTIVE,
          `授权所依据的职务任命已失效：${cursor.basis_role_assignment_id}`,
          { mandateId: id, roleAssignmentId: cursor.basis_role_assignment_id },
        );
      }
    }

    const parentId = cursor.parent_mandate_id;
    if (parentId === null || parentId === undefined) break;
    const parent = mandatesById.get(parentId);
    if (!parent) {
      throw authError(AUTH_ERROR.MANDATE_CHAIN_INVALID, `授权链断裂：缺少父 Mandate ${parentId}`, { mandateId: id });
    }
    cursor = parent;
  }

  return chain;
}

/** 签发前的字段级校验。 */
export function assertMandateFields({
  actions, toolIds, resourceScope, constraints, validFrom, expiresAt, maxDelegationDepth, delegable,
}, { maxTtlMs, now = Date.now() } = {}) {
  for (const action of actions) {
    if (!isKnownAction(action)) {
      throw authError(AUTH_ERROR.UNKNOWN_ACTION, `Mandate 含未知 action：${action}`, { action });
    }
  }
  if (new Set(actions).size !== actions.length) {
    throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, 'actions 含重复项');
  }
  if (new Set(toolIds).size !== toolIds.length) {
    throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, 'toolIds 含重复项');
  }

  const from = Date.parse(validFrom);
  const to = Date.parse(expiresAt);
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw authError(AUTH_ERROR.MANDATE_INVALID_DURATION, 'validFrom / expiresAt 不是合法时间');
  }
  if (to <= from) {
    throw authError(AUTH_ERROR.MANDATE_INVALID_DURATION, 'expiresAt 必须晚于 validFrom');
  }
  if (maxTtlMs !== undefined && (to - from) > maxTtlMs) {
    throw authError(
      AUTH_ERROR.MANDATE_INVALID_DURATION,
      `授权有效期超过上限：${Math.round((to - from) / 86400000)} 天 > ${Math.round(maxTtlMs / 86400000)} 天`,
      { ttlMs: to - from, maxTtlMs },
    );
  }
  if (to <= now) {
    throw authError(AUTH_ERROR.MANDATE_INVALID_DURATION, 'expiresAt 必须晚于当前时间');
  }
  if (typeof delegable !== 'boolean') {
    throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, 'delegable 必须是布尔值');
  }
  if (!Number.isInteger(maxDelegationDepth) || maxDelegationDepth < 0) {
    throw authError(AUTH_ERROR.MANDATE_INVALID_FIELDS, 'maxDelegationDepth 必须是非负整数');
  }
  if (!delegable && maxDelegationDepth > 0) {
    throw authError(
      AUTH_ERROR.MANDATE_INVALID_FIELDS,
      'delegable=false 时 maxDelegationDepth 必须为 0（否则语义矛盾）',
    );
  }
  void resourceScope;
  void constraints;
}

/** 子集判定：子集合必须完全包含于父集合。 */
export function isSubset(child, parent) {
  const parentSet = new Set(parent);
  return child.every((item) => parentSet.has(item));
}

/**
 * 委派不扩权校验（第 4.4 节 15 条）。
 * 任何一条不满足即拒绝，错误码稳定。
 */
export function assertDelegationNarrowing(parent, child, { parentDepth }) {
  // 1. actions 子集
  if (!isSubset(child.actions, parent.actions)) {
    const extra = child.actions.filter((a) => !parent.actions.includes(a));
    throw authError(
      AUTH_ERROR.DELEGATION_SCOPE_EXPANDED,
      `子授权 actions 超出父授权：${extra.join(', ')}`,
      { extra },
    );
  }
  // 2. toolIds 子集
  if (!isSubset(child.toolIds, parent.toolIds)) {
    const extra = child.toolIds.filter((t) => !parent.toolIds.includes(t));
    throw authError(
      AUTH_ERROR.DELEGATION_SCOPE_EXPANDED,
      `子授权 toolIds 超出父授权：${extra.join(', ')}`,
      { extra },
    );
  }
  // 3. resourceScope 子集（三个维度分别判定）
  for (const key of ['resourceTypes', 'resourceIds', 'dataDomains', 'sourceIds', 'projectIds']) {
    const childList = child.resourceScope[key] ?? [];
    const parentList = parent.resourceScope[key] ?? [];
    if (!isSubset(childList, parentList)) {
      const extra = childList.filter((x) => !parentList.includes(x));
      throw authError(
        AUTH_ERROR.DELEGATION_SCOPE_EXPANDED,
        `子授权 resourceScope.${key} 超出父授权：${extra.join(', ')}`,
        { key, extra },
      );
    }
  }
  // 4. 风险不得提高
  if (riskRank(child.constraints.maxRisk) > riskRank(parent.constraints.maxRisk)) {
    throw authError(
      AUTH_ERROR.DELEGATION_RISK_ESCALATED,
      `子授权风险上限 ${child.constraints.maxRisk} 高于父授权 ${parent.constraints.maxRisk}`,
      { childRisk: child.constraints.maxRisk, parentRisk: parent.constraints.maxRisk },
    );
  }
  // 5. 调用时长 / 输出体积不得放宽
  if (child.constraints.maxInvocationMs > parent.constraints.maxInvocationMs) {
    throw authError(AUTH_ERROR.DELEGATION_SCOPE_EXPANDED, '子授权 maxInvocationMs 放宽');
  }
  if (child.constraints.maxOutputBytes > parent.constraints.maxOutputBytes) {
    throw authError(AUTH_ERROR.DELEGATION_SCOPE_EXPANDED, '子授权 maxOutputBytes 放宽');
  }
  // 6. 有效期必须落在父授权内
  if (Date.parse(child.validFrom) < Date.parse(parent.validFrom)) {
    throw authError(AUTH_ERROR.DELEGATION_TIME_EXPANDED, '子授权开始时间早于父授权');
  }
  if (Date.parse(child.expiresAt) > Date.parse(parent.expiresAt)) {
    throw authError(AUTH_ERROR.DELEGATION_TIME_EXPANDED, '子授权过期时间晚于父授权');
  }
  // 7. 委员会不得扩大
  if (child.committeeId !== parent.committeeId) {
    throw authError(
      AUTH_ERROR.DELEGATION_COMMITTEE_MISMATCH,
      `委派不得跨委员会：父 ${parent.committeeId}，子 ${child.committeeId}`,
    );
  }
  // 8. delegable 不得突破
  if (child.delegable && !parent.delegable) {
    throw authError(AUTH_ERROR.DELEGATION_NOT_DELEGABLE, '父授权不可委派，子授权不得可委派');
  }
  // 9. 深度必须严格受父剩余深度约束
  if (!parent.delegable) {
    throw authError(AUTH_ERROR.DELEGATION_NOT_DELEGABLE, '父授权 delegable=false');
  }
  if (parent.maxDelegationDepth <= 0) {
    throw authError(AUTH_ERROR.DELEGATION_DEPTH_EXCEEDED, '父授权剩余委派深度为 0');
  }
  if (parentDepth + 1 > parent.maxDelegationDepth) {
    throw authError(
      AUTH_ERROR.DELEGATION_DEPTH_EXCEEDED,
      `委派深度超限：父已用 ${parentDepth}，父上限 ${parent.maxDelegationDepth}`,
      { parentDepth, maxDepth: parent.maxDelegationDepth },
    );
  }
  if (child.maxDelegationDepth > parent.maxDelegationDepth - 1) {
    throw authError(
      AUTH_ERROR.DELEGATION_DEPTH_EXCEEDED,
      `子授权 maxDelegationDepth ${child.maxDelegationDepth} 超过父剩余额度 ${parent.maxDelegationDepth - 1}`,
    );
  }
}

/**
 * 授权链不变量（重放后检查）。
 * 1. 任何 active Mandate 的父链必须全部 active 且未过期（以记录时间判断存在性）。
 * 2. 任何 active Delegation 的 source 与 child Mandate 必须存在。
 * 3. 不得出现「子 active 而父 revoked」。
 */
export function assertMandateChainInvariants(snapshot, { now = Date.now() } = {}) {
  const mandatesById = new Map(snapshot.mandates.map((m) => [m.mandate_id, m]));
  const problems = [];

  for (const m of snapshot.mandates) {
    if (m.status !== 'active') continue;
    // 父链必须 active（过期不在这里判，由评估器按时刻判定）
    let cursor = m.parent_mandate_id;
    const seen = new Set([m.mandate_id]);
    while (cursor !== null && cursor !== undefined) {
      if (seen.has(cursor)) {
        problems.push({ code: 'MANDATE_CHAIN_CYCLE', mandateId: m.mandate_id, at: cursor });
        break;
      }
      seen.add(cursor);
      const parent = mandatesById.get(cursor);
      if (!parent) {
        problems.push({ code: 'MANDATE_CHAIN_MISSING_PARENT', mandateId: m.mandate_id, missing: cursor });
        break;
      }
      if (parent.status !== 'active') {
        problems.push({
          code: 'MANDATE_ACTIVE_CHILD_REVOKED_PARENT',
          mandateId: m.mandate_id,
          parentMandateId: cursor,
        });
        break;
      }
      cursor = parent.parent_mandate_id;
    }
  }

  for (const d of snapshot.delegations) {
    if (d.status !== 'active') continue;
    const source = mandatesById.get(d.source_mandate_id);
    const child = mandatesById.get(d.child_mandate_id);
    if (!source || !child) {
      problems.push({
        code: 'DELEGATION_MISSING_MANDATE',
        delegationId: d.delegation_id,
        source: Boolean(source),
        child: Boolean(child),
      });
      continue;
    }
    if (source.status !== 'active') {
      problems.push({
        code: 'DELEGATION_ACTIVE_REVOKED_SOURCE',
        delegationId: d.delegation_id,
        sourceMandateId: d.source_mandate_id,
      });
    }
  }
  void now;
  return problems;
}

/** 收集某 Mandate 的全部后代（含自身），迭代 BFS。 */
export function collectMandateDescendants(snapshot, rootMandateId) {
  const childrenByParent = new Map();
  for (const m of snapshot.mandates) {
    const p = m.parent_mandate_id;
    if (p === null || p === undefined) continue;
    if (!childrenByParent.has(p)) childrenByParent.set(p, []);
    childrenByParent.get(p).push(m.mandate_id);
  }
  const out = [];
  const queue = [rootMandateId];
  const seen = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    out.push(current);
    for (const child of childrenByParent.get(current) ?? []) queue.push(child);
  }
  return out;
}

/** 收集某 Delegation 产生的子 Mandate 及其全部后代。 */
export function collectDelegationDescendants(snapshot, delegationId) {
  const delegation = snapshot.delegations.find((d) => d.delegation_id === delegationId);
  if (!delegation) {
    throw authError(AUTH_ERROR.DELEGATION_NOT_FOUND, `委派不存在：${delegationId}`, { delegationId });
  }
  return collectMandateDescendants(snapshot, delegation.child_mandate_id);
}

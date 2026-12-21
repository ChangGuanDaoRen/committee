// Knowledge 访问策略（POC-06）。
//
// 六类 Knowledge Space 的归属规则各不相同。这里集中定义，避免散落在服务层。
//
// 核心原则：
// 1. 组织授权（Mandate）与对象归属是 AND 关系，缺一不可。
// 2. RoleAssignment 只作为附加资格约束，不代替 Mandate。
// 3. Root / Chair / 任何职务名称都不自动绕过权限。
// 4. 分类（classification）是敏感度，不是访问权。
// 5. 引用类（official_archive / execution_trace）必须重新校验源对象授权。

import { knowledgeError, KNOWLEDGE_ERROR } from './knowledge-errors.mjs';

/** 每类空间必需的归属字段。 */
export const KIND_SCOPE_REQUIREMENTS = Object.freeze({
  personal_private: ['ownerPrincipalId'],
  member_memory: ['ownerPrincipalId'],
  role_memory: ['committeeId', 'roleDefinitionId'],
  committee_knowledge: ['committeeId'],
  official_archive: ['committeeId', 'sourceRef'],
  execution_trace: ['committeeId', 'sourceRef'],
});

/** 只有 owner 能读写的空间。 */
export const OWNER_ONLY_KINDS = Object.freeze(['personal_private', 'member_memory']);

/** 需要 RoleAssignment 附加约束的空间。 */
export const ROLE_BOUND_KINDS = Object.freeze(['role_memory']);

/** 需要 committeeId 的空间。 */
export const COMMITTEE_BOUND_KINDS = Object.freeze([
  'role_memory', 'committee_knowledge', 'official_archive', 'execution_trace',
]);

/** 引用类空间（必须校验源授权）。 */
export const REFERENCE_KINDS = Object.freeze(['official_archive', 'execution_trace']);

/**
 * 校验一个 Item 的归属字段是否与该 kind 匹配。
 *
 * 这是「写入前」的检查：不能让调用者创建一个「号称 personal_private 但没有 owner」的项。
 */
export function assertKindScope(kind, fields) {
  const required = KIND_SCOPE_REQUIREMENTS[kind];
  if (!required) {
    throw knowledgeError(KNOWLEDGE_ERROR.INVALID_KIND, `未知知识类型：${String(kind)}`, { kind });
  }
  for (const field of required) {
    const value = fields[field];
    if (value === null || value === undefined || value === '') {
      throw knowledgeError(
        KNOWLEDGE_ERROR.SCOPE_MISMATCH,
        `${kind} 必须提供 ${field}`,
        { kind, field },
      );
    }
  }
  // 反向检查：不该有的归属字段不应出现（避免混淆归属）
  if (OWNER_ONLY_KINDS.includes(kind) && fields.committeeId) {
    // 允许同时带 committeeId 吗？不允许：owner-only 空间的归属就是 owner。
    throw knowledgeError(
      KNOWLEDGE_ERROR.SCOPE_MISMATCH,
      `${kind} 是 owner 归属空间，不应带 committeeId（归属混淆）`,
      { kind },
    );
  }
  if (kind === 'committee_knowledge' && fields.ownerPrincipalId) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.SCOPE_MISMATCH,
      'committee_knowledge 是委员会归属空间，不应带 ownerPrincipalId',
      { kind },
    );
  }
  return true;
}

/**
 * 判断某主体是否满足「对象归属」条件。
 *
 * 注意：这只检查归属，不检查 Mandate。调用方必须先过组织授权。
 *
 * @param {object} input
 * @param {object} input.item 知识项投影
 * @param {string} input.principalId 当前主体
 * @param {object} input.snapshot 组织快照（用于校验 Membership / RoleAssignment）
 * @returns {{allowed: boolean, reasonCode?: string, reason?: string}}
 */
export function checkScopeAccess({ item, principalId, snapshot }) {
  const kind = item.kind;

  // owner-only 空间：只有 owner 本人
  if (OWNER_ONLY_KINDS.includes(kind)) {
    if (item.owner_principal_id !== principalId) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.OWNER_REQUIRED,
        reason: `${kind} 只有所有者本人可访问`,
      };
    }
    return { allowed: true };
  }

  // role_memory：必须持有该委员会的 active RoleAssignment 且指向该 RoleDefinition
  if (kind === 'role_memory') {
    const assignment = snapshot.roleAssignments.find(
      (a) => a.role_definition_id === item.role_definition_id
        && a.status === 'active'
        && isAssignmentOfPrincipal(a, principalId, snapshot),
    );
    if (!assignment) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.ROLE_ASSIGNMENT_REQUIRED,
        reason: `role_memory 需要该职务的 active 任命（roleDefinition=${item.role_definition_id}）`,
      };
    }
    // 任命必须属于同一委员会
    const membership = snapshot.memberships.find((m) => m.membership_id === assignment.membership_id);
    if (!membership || membership.committee_id !== item.committee_id) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.SCOPE_MISMATCH,
        reason: '职务任命所属委员会与知识项不一致',
      };
    }
    if (membership.status !== 'active') {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.ROLE_ASSIGNMENT_REQUIRED,
        reason: '任命对应的成员关系已撤销',
      };
    }
    return { allowed: true };
  }

  // committee_knowledge / official_archive / execution_trace：必须是对应委员会的有效成员
  if (COMMITTEE_BOUND_KINDS.includes(kind)) {
    const membership = snapshot.memberships.find(
      (m) => m.principal_id === principalId
        && m.committee_id === item.committee_id
        && m.status === 'active',
    );
    if (!membership) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.SCOPE_MISMATCH,
        reason: `需要委员会 ${item.committee_id} 的有效成员关系`,
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    reasonCode: KNOWLEDGE_ERROR.INVALID_KIND,
    reason: `未知知识类型：${kind}`,
  };
}

function isAssignmentOfPrincipal(assignment, principalId, snapshot) {
  const membership = snapshot.memberships.find((m) => m.membership_id === assignment.membership_id);
  return Boolean(membership && membership.principal_id === principalId);
}

/**
 * 判断某主体能否创建指定 kind 的知识项。
 *
 * 与读取不同：创建 role_memory 需要当前持有该职务；创建 committee_knowledge 需要是成员。
 */
export function checkCreateScope({ kind, fields, principalId, snapshot }) {
  try {
    assertKindScope(kind, fields);
  } catch (error) {
    return { allowed: false, reasonCode: error.code, reason: error.message };
  }

  if (OWNER_ONLY_KINDS.includes(kind)) {
    if (fields.ownerPrincipalId !== principalId) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.OWNER_REQUIRED,
        reason: '只能为自己创建个人知识/成员记忆',
      };
    }
    return { allowed: true };
  }

  if (kind === 'role_memory') {
    const assignment = snapshot.roleAssignments.find(
      (a) => a.role_definition_id === fields.roleDefinitionId
        && a.status === 'active'
        && isAssignmentOfPrincipal(a, principalId, snapshot),
    );
    if (!assignment) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.ROLE_ASSIGNMENT_REQUIRED,
        reason: '创建职务记忆需要该职务的 active 任命',
      };
    }
    const membership = snapshot.memberships.find((m) => m.membership_id === assignment.membership_id);
    if (!membership || membership.committee_id !== fields.committeeId) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.SCOPE_MISMATCH,
        reason: '任命所属委员会与目标委员会不一致',
      };
    }
    return { allowed: true };
  }

  if (COMMITTEE_BOUND_KINDS.includes(kind)) {
    const membership = snapshot.memberships.find(
      (m) => m.principal_id === principalId
        && m.committee_id === fields.committeeId
        && m.status === 'active',
    );
    if (!membership) {
      return {
        allowed: false,
        reasonCode: KNOWLEDGE_ERROR.SCOPE_MISMATCH,
        reason: `需要委员会 ${fields.committeeId} 的有效成员关系`,
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    reasonCode: KNOWLEDGE_ERROR.INVALID_KIND,
    reason: `未知知识类型：${kind}`,
  };
}

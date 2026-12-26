// 组织不变量（POC-02）。
//
// 为什么单独成文件：这些规则是「组织制度的可执行表达」，不是存储细节。
// 放这里可以被领域服务和测试同时引用，避免规则散落。
//
// 所有函数都是纯函数：只读传入的快照/参数，不写库。
// 写库由领域服务在事务里完成。

import { domainError, ORG_ERROR } from './errors.mjs';

/** 索引：把投影数组转成 Map，便于查找。 */
export function indexById(rows, key) {
  const map = new Map();
  for (const row of rows) map.set(row[key], row);
  return map;
}

/** 委员会按父子关系建索引：parentId → 子委员会数组。 */
export function indexChildren(committees) {
  const map = new Map();
  for (const c of committees) {
    const key = c.parent_id ?? null;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(c);
  }
  return map;
}

/**
 * 检查把 candidateParentId 设为 committeeId 的父级是否形成环。
 *
 * 用迭代而非递归：深层结构不会爆栈。
 * 从 candidateParentId 出发向上走，若回到 committeeId 则成环。
 */
export function wouldCreateCycle(committeesById, committeeId, candidateParentId) {
  if (candidateParentId === null || candidateParentId === undefined) return false;
  if (candidateParentId === committeeId) return true;

  // 从候选父级出发沿祖先链向上走：一旦遇到 committeeId，说明 committeeId
  // 将成为自己后代的后代，即成环。
  const seen = new Set();
  let cursor = candidateParentId;
  while (cursor !== null && cursor !== undefined) {
    if (cursor === committeeId) return true;
    if (seen.has(cursor)) {
      // 已有数据本身成环：这是数据损坏，必须明确报错而不是静默截断
      throw domainError(
        ORG_ERROR.COMMITTEE_CYCLE,
        `委员会层级已存在环，遍历到 ${cursor} 时重复`,
        { committeeId, at: cursor },
      );
    }
    seen.add(cursor);
    const node = committeesById.get(cursor);
    if (!node) return false; // 父级不存在：由调用方报「父级无效」
    cursor = node.parent_id ?? null;
  }
  return false;
}

/** 计算某委员会的祖先链（从近到远），迭代实现。 */
export function ancestorsOf(committeesById, committeeId) {
  const chain = [];
  const seen = new Set([committeeId]);
  let cursor = committeesById.get(committeeId)?.parent_id ?? null;
  while (cursor !== null && cursor !== undefined) {
    if (seen.has(cursor)) {
      throw domainError(ORG_ERROR.COMMITTEE_CYCLE, `祖先链出现环：${cursor}`, { committeeId });
    }
    seen.add(cursor);
    chain.push(cursor);
    cursor = committeesById.get(cursor)?.parent_id ?? null;
  }
  return chain;
}

/** 计算某委员会的子树（含自己），迭代 BFS。 */
export function subtreeOf(childrenByParent, committeeId) {
  const out = [];
  const queue = [committeeId];
  const seen = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) {
      throw domainError(ORG_ERROR.COMMITTEE_CYCLE, `子树遍历出现重复节点：${current}`, { committeeId });
    }
    seen.add(current);
    out.push(current);
    for (const child of childrenByParent.get(current) ?? []) queue.push(child.committee_id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 各实体的不变量
// ---------------------------------------------------------------------------

/** Principal 注册前检查。 */
export function assertCanRegisterPrincipal(snapshot, { principalId, kind, displayName }) {
  const byId = indexById(snapshot.principals, 'principal_id');
  if (byId.has(principalId)) {
    throw domainError(
      ORG_ERROR.PRINCIPAL_ALREADY_EXISTS,
      `Principal 已存在：${principalId}`,
      { principalId },
    );
  }
  if (kind === 'user-root') {
    const existingRoot = snapshot.principals.find((p) => p.kind === 'user-root');
    if (existingRoot) {
      throw domainError(
        ORG_ERROR.ROOT_PRINCIPAL_ALREADY_EXISTS,
        `已存在 user-root 类型 Principal：${existingRoot.principal_id}，全组织只能有一个`,
        { existingRootId: existingRoot.principal_id },
      );
    }
  }
  if (typeof displayName !== 'string' || displayName.trim() === '') {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'displayName 必须是非空字符串', { displayName });
  }
}

/** 创建委员会前检查。 */
export function assertCanCreateCommittee(snapshot, { committeeId, parentCommitteeId }) {
  const byId = indexById(snapshot.committees, 'committee_id');
  if (byId.has(committeeId)) {
    throw domainError(ORG_ERROR.COMMITTEE_ALREADY_EXISTS, `委员会已存在：${committeeId}`, { committeeId });
  }

  if (parentCommitteeId === null || parentCommitteeId === undefined) {
    // 顶级委员会：最多一个 active
    const activeRoot = snapshot.committees.find((c) => c.parent_id === null && c.status === 'active');
    if (activeRoot) {
      throw domainError(
        ORG_ERROR.COMMITTEE_ROOT_ALREADY_EXISTS,
        `已存在 active 顶级委员会：${activeRoot.committee_id}，最多允许一个`,
        { existingRootId: activeRoot.committee_id },
      );
    }
    return;
  }

  const parent = byId.get(parentCommitteeId);
  if (!parent) {
    throw domainError(
      ORG_ERROR.COMMITTEE_PARENT_INVALID,
      `父委员会不存在：${parentCommitteeId}`,
      { parentCommitteeId },
    );
  }
  if (parent.status !== 'active') {
    throw domainError(
      ORG_ERROR.COMMITTEE_ARCHIVED,
      `父委员会已归档，不能作为新委员会的父级：${parentCommitteeId}`,
      { parentCommitteeId },
    );
  }
}

/** 调整父级前检查。 */
export function assertCanChangeParent(snapshot, { committeeId, parentCommitteeId }) {
  const byId = indexById(snapshot.committees, 'committee_id');
  const target = byId.get(committeeId);
  if (!target) {
    throw domainError(ORG_ERROR.COMMITTEE_NOT_FOUND, `委员会不存在：${committeeId}`, { committeeId });
  }
  if (target.status !== 'active') {
    throw domainError(ORG_ERROR.COMMITTEE_ARCHIVED, `委员会已归档，不能改组：${committeeId}`, { committeeId });
  }

  if (parentCommitteeId === committeeId) {
    throw domainError(
      ORG_ERROR.COMMITTEE_SELF_PARENT,
      `委员会不能以自己为父级：${committeeId}`,
      { committeeId },
    );
  }

  if (parentCommitteeId === null || parentCommitteeId === undefined) {
    // 改为顶级：检查是否已有别的 active 顶级
    const activeRoot = snapshot.committees.find(
      (c) => c.parent_id === null && c.status === 'active' && c.committee_id !== committeeId,
    );
    if (activeRoot) {
      throw domainError(
        ORG_ERROR.COMMITTEE_ROOT_ALREADY_EXISTS,
        `已存在另一个 active 顶级委员会：${activeRoot.committee_id}`,
        { existingRootId: activeRoot.committee_id },
      );
    }
    return;
  }

  const parent = byId.get(parentCommitteeId);
  if (!parent) {
    throw domainError(
      ORG_ERROR.COMMITTEE_PARENT_INVALID,
      `新父委员会不存在：${parentCommitteeId}`,
      { parentCommitteeId },
    );
  }
  if (parent.status !== 'active') {
    throw domainError(
      ORG_ERROR.COMMITTEE_ARCHIVED,
      `新父委员会已归档：${parentCommitteeId}`,
      { parentCommitteeId },
    );
  }

  if (wouldCreateCycle(byId, committeeId, parentCommitteeId)) {
    throw domainError(
      ORG_ERROR.COMMITTEE_CYCLE,
      `改组会形成环：${committeeId} → ${parentCommitteeId}`,
      { committeeId, parentCommitteeId },
    );
  }
}

/** 归档委员会前检查。 */
export function assertCanArchiveCommittee(snapshot, { committeeId }) {
  const byId = indexById(snapshot.committees, 'committee_id');
  const target = byId.get(committeeId);
  if (!target) {
    throw domainError(ORG_ERROR.COMMITTEE_NOT_FOUND, `委员会不存在：${committeeId}`, { committeeId });
  }
  if (target.status === 'archived') {
    throw domainError(ORG_ERROR.COMMITTEE_ARCHIVED, `委员会已归档：${committeeId}`, { committeeId });
  }
  const activeChildren = snapshot.committees.filter(
    (c) => c.parent_id === committeeId && c.status === 'active',
  );
  if (activeChildren.length > 0) {
    throw domainError(
      ORG_ERROR.COMMITTEE_HAS_ACTIVE_CHILDREN,
      `委员会仍有 ${activeChildren.length} 个 active 子委员会，必须先处理：${activeChildren.map((c) => c.committee_id).join(', ')}`,
      { committeeId, children: activeChildren.map((c) => c.committee_id) },
    );
  }
}

/** 授予成员资格前检查。 */
export function assertCanGrantMembership(snapshot, { principalId, committeeId }) {
  const principals = indexById(snapshot.principals, 'principal_id');
  if (!principals.has(principalId)) {
    throw domainError(ORG_ERROR.PRINCIPAL_NOT_FOUND, `Principal 不存在：${principalId}`, { principalId });
  }
  const committees = indexById(snapshot.committees, 'committee_id');
  const committee = committees.get(committeeId);
  if (!committee) {
    throw domainError(ORG_ERROR.COMMITTEE_NOT_FOUND, `委员会不存在：${committeeId}`, { committeeId });
  }
  if (committee.status !== 'active') {
    throw domainError(ORG_ERROR.COMMITTEE_ARCHIVED, `委员会已归档，不能加入：${committeeId}`, { committeeId });
  }
  const existingActive = snapshot.memberships.find(
    (m) => m.principal_id === principalId && m.committee_id === committeeId && m.status === 'active',
  );
  if (existingActive) {
    throw domainError(
      ORG_ERROR.MEMBERSHIP_ALREADY_ACTIVE,
      `${principalId} 在 ${committeeId} 已有 active 成员关系：${existingActive.membership_id}`,
      { principalId, committeeId, membershipId: existingActive.membership_id },
    );
  }
}

/** 撤销成员资格前检查。 */
export function assertCanRevokeMembership(snapshot, { membershipId }) {
  const byId = indexById(snapshot.memberships, 'membership_id');
  const membership = byId.get(membershipId);
  if (!membership) {
    throw domainError(ORG_ERROR.MEMBERSHIP_NOT_FOUND, `成员关系不存在：${membershipId}`, { membershipId });
  }
  if (membership.status !== 'active') {
    throw domainError(
      ORG_ERROR.MEMBERSHIP_REVOKED,
      `成员关系已撤销：${membershipId}`,
      { membershipId, status: membership.status },
    );
  }
  return membership;
}

/** 定义职务前检查。 */
export function assertCanDefineRole(snapshot, { committeeId, name, semanticKey = null }) {
  const committees = indexById(snapshot.committees, 'committee_id');
  const committee = committees.get(committeeId);
  if (!committee) {
    throw domainError(ORG_ERROR.COMMITTEE_NOT_FOUND, `委员会不存在：${committeeId}`, { committeeId });
  }
  if (committee.status !== 'active') {
    throw domainError(ORG_ERROR.COMMITTEE_ARCHIVED, `委员会已归档，不能定义职务：${committeeId}`, { committeeId });
  }
  const dup = snapshot.roleDefinitions.find(
    (r) => r.committee_id === committeeId && r.name === name,
  );
  if (dup) {
    throw domainError(
      ORG_ERROR.ROLE_NAME_DUPLICATE,
      `委员会 ${committeeId} 已有同名职务：${name}`,
      { committeeId, name, roleDefinitionId: dup.role_definition_id },
    );
  }
  // POC-13：显式语义标识在委员会内唯一（历史未映射 semantic_key=null 不参与冲突）
  if (semanticKey) {
    const semanticDup = snapshot.roleDefinitions.find(
      (r) => r.committee_id === committeeId && r.semantic_key === semanticKey,
    );
    if (semanticDup) {
      throw domainError(
        ORG_ERROR.ROLE_SEMANTIC_KEY_DUPLICATE,
        `委员会 ${committeeId} 已有相同语义标识的职务：${semanticKey}`,
        { committeeId, semanticKey, roleDefinitionId: semanticDup.role_definition_id },
      );
    }
  }
}

/** 任命职务前检查。返回 { membership, roleDefinition } 供调用方使用。 */
export function assertCanAssignRole(snapshot, { membershipId, roleDefinitionId }) {
  const memberships = indexById(snapshot.memberships, 'membership_id');
  const membership = memberships.get(membershipId);
  if (!membership) {
    throw domainError(
      ORG_ERROR.ROLE_ASSIGNMENT_REQUIRES_MEMBERSHIP,
      `任命需要有效成员关系，找不到：${membershipId}`,
      { membershipId },
    );
  }
  if (membership.status !== 'active') {
    throw domainError(
      ORG_ERROR.ROLE_ASSIGNMENT_REQUIRES_MEMBERSHIP,
      `任命需要 active 成员关系，当前 ${membership.status}：${membershipId}`,
      { membershipId, status: membership.status },
    );
  }

  const roles = indexById(snapshot.roleDefinitions, 'role_definition_id');
  const roleDefinition = roles.get(roleDefinitionId);
  if (!roleDefinition) {
    throw domainError(ORG_ERROR.ROLE_NOT_FOUND, `职务定义不存在：${roleDefinitionId}`, { roleDefinitionId });
  }

  if (roleDefinition.committee_id !== membership.committee_id) {
    throw domainError(
      ORG_ERROR.ROLE_COMMITTEE_MISMATCH,
      `职务属于委员会 ${roleDefinition.committee_id}，成员关系属于 ${membership.committee_id}`,
      {
        roleDefinitionId,
        roleCommitteeId: roleDefinition.committee_id,
        membershipCommitteeId: membership.committee_id,
      },
    );
  }

  const existing = snapshot.roleAssignments.find(
    (a) => a.membership_id === membershipId
      && a.role_definition_id === roleDefinitionId
      && a.status === 'active',
  );
  if (existing) {
    throw domainError(
      ORG_ERROR.ROLE_ASSIGNMENT_ALREADY_ACTIVE,
      `该成员已担任此职务：${existing.role_assignment_id}`,
      { roleAssignmentId: existing.role_assignment_id },
    );
  }

  return { membership, roleDefinition };
}

/** 撤销职务任命前检查。 */
export function assertCanRevokeRoleAssignment(snapshot, { roleAssignmentId }) {
  const byId = indexById(snapshot.roleAssignments, 'role_assignment_id');
  const assignment = byId.get(roleAssignmentId);
  if (!assignment) {
    throw domainError(
      ORG_ERROR.ROLE_ASSIGNMENT_NOT_FOUND,
      `职务任命不存在：${roleAssignmentId}`,
      { roleAssignmentId },
    );
  }
  if (assignment.status !== 'active') {
    throw domainError(
      ORG_ERROR.ROLE_ASSIGNMENT_NOT_FOUND,
      `职务任命已撤销：${roleAssignmentId}`,
      { roleAssignmentId, status: assignment.status },
    );
  }
  return assignment;
}

/**
 * 级联撤销计划：给定一个 Membership，算出撤销它需要哪些事件。
 *
 * 顺序很重要：先撤职务，再撤成员资格。
 * 这样任何时刻观察事件流，都不会出现「成员已撤销但职务仍 active」的中间态。
 */
export function planCascadeRevocation(snapshot, { membershipId, reason = null }) {
  const activeAssignments = snapshot.roleAssignments.filter(
    (a) => a.membership_id === membershipId && a.status === 'active',
  );
  // 稳定排序，保证同样输入得到同样事件顺序
  activeAssignments.sort((a, b) => a.role_assignment_id.localeCompare(b.role_assignment_id));

  return {
    roleAssignmentIds: activeAssignments.map((a) => a.role_assignment_id),
    reason,
  };
}

/**
 * 归档委员会的影响范围：该委员会下所有 active 成员关系与 active 职务任命。
 * 返回撤销计划，供领域服务构造批量事件。
 */
export function planCommitteeArchive(snapshot, { committeeId }) {
  const memberships = snapshot.memberships.filter(
    (m) => m.committee_id === committeeId && m.status === 'active',
  );
  memberships.sort((a, b) => a.membership_id.localeCompare(b.membership_id));
  const membershipIds = new Set(memberships.map((m) => m.membership_id));

  const assignments = snapshot.roleAssignments.filter(
    (a) => membershipIds.has(a.membership_id) && a.status === 'active',
  );
  assignments.sort((a, b) => a.role_assignment_id.localeCompare(b.role_assignment_id));

  return {
    roleAssignmentIds: assignments.map((a) => a.role_assignment_id),
    membershipIds: memberships.map((m) => m.membership_id),
  };
}

/** 重放时的防御性环检测：发现环就报错，不静默截断。 */
export function assertNoCycles(committees) {
  const byId = indexById(committees, 'committee_id');
  for (const c of committees) {
    const seen = new Set([c.committee_id]);
    let cursor = c.parent_id ?? null;
    while (cursor !== null && cursor !== undefined) {
      if (seen.has(cursor)) {
        throw domainError(
          ORG_ERROR.COMMITTEE_CYCLE,
          `投影中委员会层级成环：${c.committee_id} 的祖先链回到 ${cursor}`,
          { committeeId: c.committee_id, at: cursor },
        );
      }
      seen.add(cursor);
      const node = byId.get(cursor);
      if (!node) break; // 父级缺失由外键/其他检查负责
      cursor = node.parent_id ?? null;
    }
  }
}

/**
 * 重放时检查级联不变量：任何 active RoleAssignment 的 Membership 必须 active。
 * 这是 POC-02 最重要的不变量，必须在重放后守住。
 */
export function assertAssignmentImpliesActiveMembership(assignments, memberships) {
  const byId = indexById(memberships, 'membership_id');
  for (const a of assignments) {
    if (a.status !== 'active') continue;
    const m = byId.get(a.membership_id);
    if (!m) {
      throw domainError(
        ORG_ERROR.REPLAY_INVARIANT_VIOLATION,
        `active 职务任命 ${a.role_assignment_id} 指向不存在的成员关系 ${a.membership_id}`,
        { roleAssignmentId: a.role_assignment_id, membershipId: a.membership_id },
      );
    }
    if (m.status !== 'active') {
      throw domainError(
        ORG_ERROR.REPLAY_INVARIANT_VIOLATION,
        `active 职务任命 ${a.role_assignment_id} 的成员关系已 ${m.status}`,
        { roleAssignmentId: a.role_assignment_id, membershipId: a.membership_id, status: m.status },
      );
    }
  }
}

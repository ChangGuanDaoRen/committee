// 事件投影（POC-02）。
//
// 为什么要有「写库」和「内存」两套实现：
// - 写库版：正常写入与投影重建时更新 SQLite 表。
// - 内存版：一致性自检时在内存里重放同一批事件，与库里的投影比对。
// 两者必须对同一事件序列得到等价结果，否则自检就失去意义。
// 为降低分叉风险，两个版本共享同一份「事件 → 记录」的纯计算函数（derive）。
//
// 旧事件兼容（POC-01 的 MembershipGranted 带 role）：
// - 旧事件不修改 payload。
// - 重放时若发现合法 role，确定性生成 RoleDefinition 与 RoleAssignment。
// - ID 由事件 id + role 名派生，保证每次重建得到同一 ID。
// - assignedBy 用原始事件的 actorRef。

import crypto from 'node:crypto';
import { domainError, ORG_ERROR } from './errors.mjs';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { ROLE_SCOPES } from './events.mjs';

/** 由字符串稳定派生 ID（不随机，保证重建一致）。 */
export function deriveId(prefix, ...parts) {
  const digest = crypto.createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex');
  return `${prefix}-${digest.slice(0, 16)}`;
}

/**
 * 纯计算：把一条事件翻译成「要写入哪些投影行」。
 * 返回 { principals, committees, memberships, roleDefinitions, roleAssignments } 的增量数组。
 * 不读库、不写库，只根据事件本身决定。
 */
export function deriveProjectionRows(event) {
  const p = event.payload ?? {};
  const at = event.recordedAt;
  const out = {
    principals: [], committees: [], memberships: [], roleDefinitions: [], roleAssignments: [],
    mandates: [], delegations: [],
  };

  switch (event.eventType) {
    case 'PrincipalRegistered':
      out.principals.push({
        principal_id: p.principalId,
        kind: p.kind,
        display_name: p.displayName,
        created_at: at,
      });
      return out;

    case 'CommitteeCreated':
      out.committees.push({
        committee_id: p.committeeId,
        name: p.name,
        parent_id: p.parentCommitteeId ?? null,
        status: 'active',
        charter_revision_ref: p.charterRevisionRef ?? null,
        created_at: at,
      });
      return out;

    case 'CommitteeParentChanged':
      out.committees.push({ committee_id: p.committeeId, parent_id: p.parentCommitteeId ?? null });
      return out;

    case 'CommitteeArchived':
      out.committees.push({ committee_id: p.committeeId, status: 'archived' });
      return out;

    case 'MembershipGranted': {
      out.memberships.push({
        membership_id: p.membershipId,
        principal_id: p.principalId,
        committee_id: p.committeeId,
        granted_at: at,
        revoked_at: null,
        status: 'active',
      });
      // 旧事件兼容：POC-01 的 payload 可能带 role。
      if (p.role !== undefined) {
        const legacy = deriveLegacyRole(event, p.role);
        out.roleDefinitions.push(legacy.roleDefinition);
        out.roleAssignments.push(legacy.roleAssignment);
      }
      return out;
    }

    case 'MembershipRevoked':
      out.memberships.push({
        membership_id: p.membershipId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    case 'RoleDefined':
      out.roleDefinitions.push({
        role_definition_id: p.roleDefinitionId,
        committee_id: p.committeeId,
        name: p.name,
        scope: p.scope,
        defined_at: at,
      });
      return out;

    case 'RoleAssigned':
      out.roleAssignments.push({
        role_assignment_id: p.roleAssignmentId,
        membership_id: p.membershipId,
        role_definition_id: p.roleDefinitionId,
        assigned_by: p.assignedBy,
        assigned_at: at,
        revoked_at: null,
        status: 'active',
      });
      return out;

    case 'RoleAssignmentRevoked':
      out.roleAssignments.push({
        role_assignment_id: p.roleAssignmentId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    case 'MandateIssued':
      out.mandates.push({
        mandate_id: p.mandateId,
        issuer_principal_id: p.issuerPrincipalId,
        grantee_principal_id: p.granteePrincipalId,
        committee_id: p.committeeId,
        membership_id: p.membershipId,
        basis_role_assignment_id: p.basisRoleAssignmentId ?? null,
        actions_json: canonicalJson(p.actions),
        tool_ids_json: canonicalJson(p.toolIds),
        resource_scope_json: canonicalJson(p.resourceScope),
        constraints_json: canonicalJson(p.constraints),
        valid_from: p.validFrom,
        expires_at: p.expiresAt,
        delegable: p.delegable ? 1 : 0,
        max_delegation_depth: p.maxDelegationDepth,
        parent_mandate_id: p.parentMandateId ?? null,
        delegation_id: p.delegationId ?? null,
        policy_version: p.policyVersion,
        status: 'active',
        issued_at: at,
        revoked_at: null,
        request_fingerprint: event.requestHash ?? '',
      });
      return out;

    case 'MandateRevoked':
      out.mandates.push({
        mandate_id: p.mandateId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    case 'DelegationCreated':
      out.delegations.push({
        delegation_id: p.delegationId,
        source_mandate_id: p.sourceMandateId,
        child_mandate_id: p.childMandateId,
        delegator_principal_id: p.delegatorPrincipalId,
        delegatee_principal_id: p.delegateePrincipalId,
        depth: p.depth,
        status: 'active',
        created_at: at,
        revoked_at: null,
      });
      return out;

    case 'DelegationRevoked':
      out.delegations.push({
        delegation_id: p.delegationId,
        status: 'revoked',
        revoked_at: at,
      });
      return out;

    default:
      throw domainError(
        ORG_ERROR.INVALID_INPUT,
        `投影不认识事件类型：${event.eventType}`,
        { eventType: event.eventType },
      );
  }
}

/**
 * 旧事件 role 兼容。
 * 异常 role 值不得静默忽略：非法类型直接报错（可审计的失败路径）。
 */
function deriveLegacyRole(event, role) {
  if (typeof role !== 'string' || role.trim() === '') {
    throw domainError(
      ORG_ERROR.REPLAY_INVARIANT_VIOLATION,
      `历史 MembershipGranted(${event.eventId}) 的 role 不是合法非空字符串：${String(role)}`,
      { eventId: event.eventId, role },
    );
  }
  const p = event.payload;
  const name = role.trim();
  // scope 判定：leadership 是常见管理类命名；其余归 member。
  // 这是兼容期的确定性规则，不引入新制度语义。
  const scope = /lead|chair|head|president|admin|secretary/i.test(name) ? 'leadership' : 'member';
  if (!ROLE_SCOPES.includes(scope)) {
    throw domainError(ORG_ERROR.REPLAY_INVARIANT_VIOLATION, `派生 scope 非法：${scope}`, { scope });
  }

  const roleDefinitionId = deriveId('rd-legacy', p.committeeId, name);
  const roleAssignmentId = deriveId('ra-legacy', p.membershipId, roleDefinitionId);
  return {
    roleDefinition: {
      role_definition_id: roleDefinitionId,
      committee_id: p.committeeId,
      name,
      scope,
      defined_at: event.recordedAt,
    },
    roleAssignment: {
      role_assignment_id: roleAssignmentId,
      membership_id: p.membershipId,
      role_definition_id: roleDefinitionId,
      assigned_by: event.actorRef,
      assigned_at: event.recordedAt,
      revoked_at: null,
      status: 'active',
    },
  };
}

// ---------------------------------------------------------------------------
// 写库版
// ---------------------------------------------------------------------------

/** 把一条事件应用到 SQLite 投影表（必须在事务内调用）。 */
export function applyEventToDb(db, event) {
  const rows = deriveProjectionRows(event);

  for (const r of rows.principals) {
    db.run(
      `INSERT INTO org_projection_principal (principal_id, kind, display_name, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(principal_id) DO UPDATE SET
         kind = excluded.kind, display_name = excluded.display_name`,
      r.principal_id, r.kind, r.display_name, r.created_at,
    );
  }

  for (const r of rows.committees) {
    // 部分字段更新（如仅改 parent_id / status）用 COALESCE 保留原值
    const existing = db.get('SELECT * FROM org_projection_committee WHERE committee_id = ?', r.committee_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_committee SET
           name = ?, parent_id = ?, status = ?, charter_revision_ref = ?
         WHERE committee_id = ?`,
        r.name ?? existing.name,
        r.parent_id !== undefined ? r.parent_id : existing.parent_id,
        r.status ?? existing.status,
        r.charter_revision_ref !== undefined ? r.charter_revision_ref : existing.charter_revision_ref,
        r.committee_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_committee
           (committee_id, name, parent_id, status, charter_revision_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        r.committee_id, r.name, r.parent_id ?? null, r.status ?? 'active',
        r.charter_revision_ref ?? null, r.created_at,
      );
    }
  }

  for (const r of rows.memberships) {
    const existing = db.get('SELECT * FROM org_projection_membership WHERE membership_id = ?', r.membership_id);
    if (existing) {
      db.run(
        `UPDATE org_projection_membership SET status = ?, revoked_at = ? WHERE membership_id = ?`,
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.membership_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_membership
           (membership_id, principal_id, committee_id, granted_at, revoked_at, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        r.membership_id, r.principal_id, r.committee_id, r.granted_at,
        r.revoked_at ?? null, r.status ?? 'active',
      );
    }
  }

  for (const r of rows.roleDefinitions) {
    db.run(
      `INSERT INTO org_projection_role_definition
         (role_definition_id, committee_id, name, scope, defined_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(role_definition_id) DO NOTHING`,
      r.role_definition_id, r.committee_id, r.name, r.scope, r.defined_at,
    );
  }

  for (const r of rows.mandates) {
    const existing = db.get('SELECT * FROM org_projection_mandate WHERE mandate_id = ?', r.mandate_id);
    if (existing) {
      db.run(
        'UPDATE org_projection_mandate SET status = ?, revoked_at = ? WHERE mandate_id = ?',
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.mandate_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_mandate
           (mandate_id, issuer_principal_id, grantee_principal_id, committee_id, membership_id,
            basis_role_assignment_id, actions_json, tool_ids_json, resource_scope_json, constraints_json,
            valid_from, expires_at, delegable, max_delegation_depth, parent_mandate_id, delegation_id,
            policy_version, status, issued_at, revoked_at, request_fingerprint)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.mandate_id, r.issuer_principal_id, r.grantee_principal_id, r.committee_id, r.membership_id,
        r.basis_role_assignment_id, r.actions_json, r.tool_ids_json, r.resource_scope_json, r.constraints_json,
        r.valid_from, r.expires_at, r.delegable, r.max_delegation_depth, r.parent_mandate_id, r.delegation_id,
        r.policy_version, r.status, r.issued_at, r.revoked_at, r.request_fingerprint,
      );
    }
  }

  for (const r of rows.delegations) {
    const existing = db.get('SELECT * FROM org_projection_delegation WHERE delegation_id = ?', r.delegation_id);
    if (existing) {
      db.run(
        'UPDATE org_projection_delegation SET status = ?, revoked_at = ? WHERE delegation_id = ?',
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.delegation_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_delegation
           (delegation_id, source_mandate_id, child_mandate_id, delegator_principal_id,
            delegatee_principal_id, depth, status, created_at, revoked_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        r.delegation_id, r.source_mandate_id, r.child_mandate_id, r.delegator_principal_id,
        r.delegatee_principal_id, r.depth, r.status, r.created_at, r.revoked_at,
      );
    }
  }

  for (const r of rows.roleAssignments) {
    const existing = db.get(
      'SELECT * FROM org_projection_role_assignment WHERE role_assignment_id = ?', r.role_assignment_id,
    );
    if (existing) {
      db.run(
        `UPDATE org_projection_role_assignment SET status = ?, revoked_at = ? WHERE role_assignment_id = ?`,
        r.status ?? existing.status,
        r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
        r.role_assignment_id,
      );
    } else {
      db.run(
        `INSERT INTO org_projection_role_assignment
           (role_assignment_id, membership_id, role_definition_id, assigned_by, assigned_at, revoked_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        r.role_assignment_id, r.membership_id, r.role_definition_id,
        r.assigned_by, r.assigned_at, r.revoked_at ?? null, r.status ?? 'active',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 内存版（一致性自检用）
// ---------------------------------------------------------------------------

export function createMemoryProjection() {
  return {
    principals: new Map(),
    committees: new Map(),
    memberships: new Map(),
    roleDefinitions: new Map(),
    roleAssignments: new Map(),
    mandates: new Map(),
    delegations: new Map(),
  };
}

/** 把一条事件应用到内存投影（与写库版语义一致）。 */
export function applyEventToMemory(state, event) {
  const rows = deriveProjectionRows(event);

  for (const r of rows.principals) state.principals.set(r.principal_id, { ...r });
  for (const r of rows.committees) {
    const existing = state.committees.get(r.committee_id);
    if (existing) {
      state.committees.set(r.committee_id, {
        ...existing,
        name: r.name ?? existing.name,
        parent_id: r.parent_id !== undefined ? r.parent_id : existing.parent_id,
        status: r.status ?? existing.status,
        charter_revision_ref: r.charter_revision_ref !== undefined
          ? r.charter_revision_ref : existing.charter_revision_ref,
      });
    } else {
      state.committees.set(r.committee_id, {
        committee_id: r.committee_id,
        name: r.name,
        parent_id: r.parent_id ?? null,
        status: r.status ?? 'active',
        charter_revision_ref: r.charter_revision_ref ?? null,
        created_at: r.created_at,
      });
    }
  }
  for (const r of rows.memberships) {
    const existing = state.memberships.get(r.membership_id);
    if (existing) {
      state.memberships.set(r.membership_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.memberships.set(r.membership_id, {
        membership_id: r.membership_id,
        principal_id: r.principal_id,
        committee_id: r.committee_id,
        granted_at: r.granted_at,
        revoked_at: r.revoked_at ?? null,
        status: r.status ?? 'active',
      });
    }
  }
  for (const r of rows.roleDefinitions) {
    if (!state.roleDefinitions.has(r.role_definition_id)) {
      state.roleDefinitions.set(r.role_definition_id, { ...r });
    }
  }
  for (const r of rows.mandates) {
    const existing = state.mandates.get(r.mandate_id);
    if (existing) {
      state.mandates.set(r.mandate_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.mandates.set(r.mandate_id, { ...r });
    }
  }
  for (const r of rows.delegations) {
    const existing = state.delegations.get(r.delegation_id);
    if (existing) {
      state.delegations.set(r.delegation_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.delegations.set(r.delegation_id, { ...r });
    }
  }

  for (const r of rows.roleAssignments) {
    const existing = state.roleAssignments.get(r.role_assignment_id);
    if (existing) {
      state.roleAssignments.set(r.role_assignment_id, {
        ...existing,
        status: r.status ?? existing.status,
        revoked_at: r.revoked_at !== undefined ? r.revoked_at : existing.revoked_at,
      });
    } else {
      state.roleAssignments.set(r.role_assignment_id, {
        role_assignment_id: r.role_assignment_id,
        membership_id: r.membership_id,
        role_definition_id: r.role_definition_id,
        assigned_by: r.assigned_by,
        assigned_at: r.assigned_at,
        revoked_at: r.revoked_at ?? null,
        status: r.status ?? 'active',
      });
    }
  }
}

/** 把内存投影转成与 SQLite 查询结果同形的数组（排序一致）。 */
export function memoryProjectionToRows(state) {
  const byKey = (key) => (a, b) => String(a[key]).localeCompare(String(b[key]));
  return {
    principals: [...state.principals.values()].sort(byKey('principal_id')),
    committees: [...state.committees.values()].sort(byKey('committee_id')),
    memberships: [...state.memberships.values()].sort(byKey('membership_id')),
    roleDefinitions: [...state.roleDefinitions.values()].sort(byKey('role_definition_id')),
    roleAssignments: [...state.roleAssignments.values()].sort(byKey('role_assignment_id')),
    mandates: [...state.mandates.values()].sort(byKey('mandate_id')),
    delegations: [...state.delegations.values()].sort(byKey('delegation_id')),
  };
}

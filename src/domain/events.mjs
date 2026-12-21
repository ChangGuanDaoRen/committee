// 组织事件目录与 payload 校验（POC-02）。
//
// 九类核心事件，每类都有明确组织语义，不用万能 EntityUpdated。
// 校验放在这里而不是投影里：事件一旦落库就是历史事实，
// 不合法的 payload 必须在写入前被拒绝，而不是等到重建投影时才炸。

import { domainError, ORG_ERROR } from './errors.mjs';

/** 事件结构版本。POC-02 新增事件为 v2；POC-01 旧事件保持 v1。 */
export const EVENT_SCHEMA_VERSION = 2;
export const LEGACY_EVENT_SCHEMA_VERSION = 1;

export const PRINCIPAL_KINDS = Object.freeze(['user-root', 'agent', 'service']);
export const COMMITTEE_STATUSES = Object.freeze(['active', 'archived']);
export const ROLE_SCOPES = Object.freeze(['member', 'leadership']);
export const MEMBERSHIP_STATUSES = Object.freeze(['active', 'revoked']);
export const ASSIGNMENT_STATUSES = Object.freeze(['active', 'revoked']);

export const EVENT_TYPES = Object.freeze([
  'PrincipalRegistered',
  'CommitteeCreated',
  'CommitteeParentChanged',
  'CommitteeArchived',
  'MembershipGranted',
  'MembershipRevoked',
  'RoleDefined',
  'RoleAssigned',
  'RoleAssignmentRevoked',
]);

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是非空字符串`, { field });
  }
  return value;
}

function requireNullableString(value, field) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是字符串或 null`, { field });
  }
  return value;
}

function requireEnum(value, allowed, field, code = ORG_ERROR.INVALID_INPUT) {
  if (!allowed.includes(value)) {
    throw domainError(code, `${field} 必须是 ${allowed.join(' / ')} 之一，收到 ${String(value)}`, { field, value });
  }
  return value;
}

/**
 * 校验并规范化事件 payload。
 * @param {string} eventType
 * @param {object} payload
 * @param {number} [schemaVersion] 事件结构版本。v1 是 POC-01 遗留格式，v2 是 POC-02 当前格式。
 *   差异：v1 的 MembershipGranted 允许 role 字段；v2 拒绝。
 *   保留 v1 校验路径的目的：历史兼容与迁移测试需要真实构造旧格式事件。
 */
export function validatePayload(eventType, payload, schemaVersion = EVENT_SCHEMA_VERSION) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'payload 必须是对象');
  }
  const p = payload;
  switch (eventType) {
    case 'PrincipalRegistered':
      return {
        principalId: requireNonEmptyString(p.principalId, 'principalId'),
        kind: requireEnum(p.kind, PRINCIPAL_KINDS, 'kind', ORG_ERROR.INVALID_PRINCIPAL_KIND),
        displayName: requireNonEmptyString(p.displayName, 'displayName'),
      };

    case 'CommitteeCreated':
      return {
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        name: requireNonEmptyString(p.name, 'name'),
        parentCommitteeId: requireNullableString(p.parentCommitteeId, 'parentCommitteeId'),
        ...(p.charterRevisionRef === undefined ? {} : { charterRevisionRef: requireNullableString(p.charterRevisionRef, 'charterRevisionRef') }),
      };

    case 'CommitteeParentChanged':
      return {
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        parentCommitteeId: requireNullableString(p.parentCommitteeId, 'parentCommitteeId'),
      };

    case 'CommitteeArchived':
      return {
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        ...(p.reason === undefined ? {} : { reason: requireNonEmptyString(p.reason, 'reason') }),
      };

    case 'MembershipGranted': {
      // v1（POC-01 遗留）允许 role；v2（POC-02）拒绝，职务改由 RoleAssigned 表达。
      const allowLegacyRole = schemaVersion < EVENT_SCHEMA_VERSION;
      if (!allowLegacyRole && p.role !== undefined) {
        throw domainError(
          ORG_ERROR.INVALID_INPUT,
          'MembershipGranted 不再接受 role 字段，职务请用 RoleAssigned',
          { field: 'role' },
        );
      }
      const out = {
        membershipId: requireNonEmptyString(p.membershipId, 'membershipId'),
        principalId: requireNonEmptyString(p.principalId, 'principalId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
      };
      if (allowLegacyRole && p.role !== undefined) {
        out.role = requireNonEmptyString(p.role, 'role');
      }
      return out;
    }

    case 'MembershipRevoked':
      return {
        membershipId: requireNonEmptyString(p.membershipId, 'membershipId'),
        ...(p.reason === undefined ? {} : { reason: requireNonEmptyString(p.reason, 'reason') }),
      };

    case 'RoleDefined':
      return {
        roleDefinitionId: requireNonEmptyString(p.roleDefinitionId, 'roleDefinitionId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        name: requireNonEmptyString(p.name, 'name'),
        scope: requireEnum(p.scope, ROLE_SCOPES, 'scope', ORG_ERROR.ROLE_INVALID_SCOPE),
      };

    case 'RoleAssigned':
      return {
        roleAssignmentId: requireNonEmptyString(p.roleAssignmentId, 'roleAssignmentId'),
        membershipId: requireNonEmptyString(p.membershipId, 'membershipId'),
        roleDefinitionId: requireNonEmptyString(p.roleDefinitionId, 'roleDefinitionId'),
        assignedBy: requireNonEmptyString(p.assignedBy, 'assignedBy'),
      };

    case 'RoleAssignmentRevoked':
      return {
        roleAssignmentId: requireNonEmptyString(p.roleAssignmentId, 'roleAssignmentId'),
        ...(p.reason === undefined ? {} : { reason: requireNonEmptyString(p.reason, 'reason') }),
      };

    default:
      throw domainError(ORG_ERROR.INVALID_INPUT, `未知事件类型：${String(eventType)}`, { eventType });
  }
}

/** 判断事件类型是否属于 POC-02 目录。 */
export function isKnownEventType(eventType) {
  return EVENT_TYPES.includes(eventType);
}

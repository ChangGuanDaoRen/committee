// 组织事件目录与 payload 校验（POC-02）。
//
// 九类核心事件，每类都有明确组织语义，不用万能 EntityUpdated。
// 校验放在这里而不是投影里：事件一旦落库就是历史事实，
// 不合法的 payload 必须在写入前被拒绝，而不是等到重建投影时才炸。

import { domainError, ORG_ERROR } from './errors.mjs';
import { validateGovernancePayload, isGovernanceEventType } from '../governance/governance-events.mjs';

/** 事件结构版本。POC-03 新增授权事件为 v3；POC-01/POC-02 旧事件保持 v1/v2。 */
export const EVENT_SCHEMA_VERSION = 5;
export const LEGACY_EVENT_SCHEMA_VERSION = 1;

export const PRINCIPAL_KINDS = Object.freeze(['user-root', 'agent', 'service']);
export const COMMITTEE_STATUSES = Object.freeze(['active', 'archived']);
export const ROLE_SCOPES = Object.freeze(['member', 'leadership']);
export const MEMBERSHIP_STATUSES = Object.freeze(['active', 'revoked']);
export const ASSIGNMENT_STATUSES = Object.freeze(['active', 'revoked']);
export const MANDATE_STATUSES = Object.freeze(['active', 'revoked']);
export const DELEGATION_STATUSES = Object.freeze(['active', 'revoked']);
export const RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const DATA_DOMAINS = Object.freeze(['public', 'internal', 'confidential']);
/** 普通 Mandate 的最长有效期（30 天）。 */
export const MAX_MANDATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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
  'MandateIssued',
  'MandateRevoked',
  'DelegationCreated',
  'DelegationRevoked',
  // POC-05 治理事件（由 governance-events.mjs 校验）
  'MeetingScheduled',
  'MeetingOpened',
  'MeetingAttendanceRecorded',
  'MeetingClosed',
  'MeetingCancelled',
  'ProposalSubmitted',
  'ProposalAmended',
  'ProposalWithdrawn',
  'ProposalDeferred',
  'VoteOpened',
  'VoteCast',
  'VoteClosed',
  'DecisionRecorded',
  'MeetingMinutesDrafted',
  'MeetingMinutesApproved',
  // POC-13 组织实体化事件
  'AgendaCreated',
  'AgendaItemAdded',
  'AgendaItemReordered',
  'AgendaFrozen',
  'AgendaAmended',
  'ResolutionIssued',
  'ResolutionSuperseded',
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


function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是布尔值`, { field });
  }
  return value;
}

function requireNonNegativeInt(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是非负整数`, { field, value });
  }
  return value;
}

function requirePositiveInt(value, field) {
  if (!Number.isInteger(value) || value < 1) {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是正整数`, { field, value });
  }
  return value;
}

function requireSha256(value, field) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是 64 位小写十六进制 SHA-256`, { field });
  }
  return value;
}

function requireIsoString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是 ISO 时间字符串`, { field });
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 不是合法时间：${value}`, { field, value });
  }
  return new Date(ms).toISOString();
}

/**
 * 字符串数组：去重 + 确定性排序，保证指纹稳定。
 * allowEmpty=true 用于 toolIds：纯组织授权不授予任何工具，空数组是合法语义。
 */
function requireOrderedStringArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是非空字符串数组`, { field });
  }
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
      throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 含非法元素`, { field, item });
    }
    if (seen.has(item)) {
      throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 含重复元素`, { field, item });
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function requireSortedStringArray(value, field, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是字符串数组`, { field });
  }
  if (value.length === 0) {
    if (allowEmpty) return [];
    throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 必须是非空字符串数组`, { field });
  }
  const out = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 含非法元素`, { field, item });
    }
    if (item.length > 200) {
      throw domainError(ORG_ERROR.INVALID_INPUT, `${field} 元素过长（>200）`, { field });
    }
    out.add(item);
  }
  return [...out].sort();
}

/** resourceScope：结构化、无通配符、无表达式。 */
function requireResourceScope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'resourceScope 必须是对象');
  }
  const allowed = new Set(['resourceTypes', 'resourceIds', 'dataDomains', 'sourceIds', 'projectIds']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw domainError(ORG_ERROR.INVALID_INPUT, `resourceScope 含未知字段：${key}`, { field: key });
    }
  }
  const out = {};
  // POC-11：sourceIds / projectIds 是可选的来源级/项目级作用域。
  // 未提供时不写入 out（保持既有 Mandate 的 resourceScope 形状不变）。
  const KEY_LIST = ['resourceTypes', 'resourceIds', 'dataDomains', 'sourceIds', 'projectIds'];
  for (const key of KEY_LIST) {
    const arr = value[key];
    if (arr === undefined) {
      if (key === 'resourceTypes' || key === 'resourceIds' || key === 'dataDomains') out[key] = [];
      continue;
    }
    if (!Array.isArray(arr)) {
      throw domainError(ORG_ERROR.INVALID_INPUT, `resourceScope.${key} 必须是数组`, { field: key });
    }
    const set = new Set();
    for (const item of arr) {
      if (typeof item !== 'string' || item.trim() === '') {
        throw domainError(ORG_ERROR.INVALID_INPUT, `resourceScope.${key} 含非法元素`, { field: key });
      }
      if (item === '*' || item.includes('*')) {
        throw domainError(ORG_ERROR.INVALID_INPUT, `resourceScope.${key} 不允许通配符：${item}`, { field: key });
      }
      if (/[\u0000-\u001f]/.test(item)) {
        throw domainError(ORG_ERROR.INVALID_INPUT, `resourceScope.${key} 含控制字符`, { field: key });
      }
      set.add(item);
    }
    out[key] = [...set].sort();
  }
  return out;
}

/** constraints：固定字段、固定枚举，不接受未知键。 */
function requireConstraints(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'constraints 必须是对象');
  }
  const allowed = new Set(['maxRisk', 'maxInvocationMs', 'maxOutputBytes', 'networkAllowed', 'dataDomains']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw domainError(ORG_ERROR.INVALID_INPUT, `constraints 含未知字段：${key}`, { field: key });
    }
  }
  const maxRisk = value.maxRisk;
  if (!RISK_LEVELS.includes(maxRisk)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, `constraints.maxRisk 必须是 ${RISK_LEVELS.join(' / ')}`, { field: 'maxRisk' });
  }
  const maxInvocationMs = value.maxInvocationMs;
  if (!Number.isInteger(maxInvocationMs) || maxInvocationMs <= 0 || maxInvocationMs > 600000) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'constraints.maxInvocationMs 必须是 1..600000 的整数', { field: 'maxInvocationMs' });
  }
  const maxOutputBytes = value.maxOutputBytes;
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > 64 * 1024 * 1024) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'constraints.maxOutputBytes 必须是 1..67108864 的整数', { field: 'maxOutputBytes' });
  }
  if (typeof value.networkAllowed !== 'boolean') {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'constraints.networkAllowed 必须是布尔值', { field: 'networkAllowed' });
  }
  if (value.networkAllowed === true) {
    throw domainError(ORG_ERROR.INVALID_INPUT, '本阶段不允许网络访问（networkAllowed 必须为 false）', { field: 'networkAllowed' });
  }
  const out = {
    maxRisk,
    maxInvocationMs,
    maxOutputBytes,
    networkAllowed: false,
  };
  if (value.dataDomains !== undefined) {
    if (!Array.isArray(value.dataDomains)) {
      throw domainError(ORG_ERROR.INVALID_INPUT, 'constraints.dataDomains 必须是数组', { field: 'dataDomains' });
    }
    const set = new Set();
    for (const d of value.dataDomains) {
      if (!DATA_DOMAINS.includes(d)) {
        throw domainError(ORG_ERROR.INVALID_INPUT, `constraints.dataDomains 含非法值：${String(d)}`, { field: 'dataDomains' });
      }
      set.add(d);
    }
    out.dataDomains = [...set].sort();
  }
  return out;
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
  // 治理事件交给 governance-events.mjs 校验（职责分离，错误码保持治理域语义）
  if (isGovernanceEventType(eventType)) {
    return validateGovernancePayload(eventType, payload);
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
        ...(p.semanticKey === undefined ? {} : { semanticKey: requireNonEmptyString(p.semanticKey, 'semanticKey') }),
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

    case 'MandateIssued':
      return {
        mandateId: requireNonEmptyString(p.mandateId, 'mandateId'),
        issuerPrincipalId: requireNonEmptyString(p.issuerPrincipalId, 'issuerPrincipalId'),
        granteePrincipalId: requireNonEmptyString(p.granteePrincipalId, 'granteePrincipalId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        membershipId: requireNonEmptyString(p.membershipId, 'membershipId'),
        basisRoleAssignmentId: requireNullableString(p.basisRoleAssignmentId, 'basisRoleAssignmentId'),
        actions: requireSortedStringArray(p.actions, 'actions'),
        toolIds: requireSortedStringArray(p.toolIds, 'toolIds', { allowEmpty: true }),
        resourceScope: requireResourceScope(p.resourceScope),
        constraints: requireConstraints(p.constraints),
        validFrom: requireIsoString(p.validFrom, 'validFrom'),
        expiresAt: requireIsoString(p.expiresAt, 'expiresAt'),
        delegable: requireBoolean(p.delegable, 'delegable'),
        maxDelegationDepth: requireNonNegativeInt(p.maxDelegationDepth, 'maxDelegationDepth'),
        parentMandateId: requireNullableString(p.parentMandateId, 'parentMandateId'),
        delegationId: requireNullableString(p.delegationId, 'delegationId'),
        policyVersion: requireNonEmptyString(p.policyVersion, 'policyVersion'),
        // POC-05：Decision → Mandate 依据关联（历史 Mandate 为 null）
        basisDecisionId: requireNullableString(p.basisDecisionId, 'basisDecisionId'),
        basisResolutionId: requireNullableString(p.basisResolutionId, 'basisResolutionId'),
      };

    case 'MandateRevoked':
      return {
        mandateId: requireNonEmptyString(p.mandateId, 'mandateId'),
        ...(p.reason === undefined ? {} : { reason: requireNonEmptyString(p.reason, 'reason') }),
      };

    case 'DelegationCreated':
      return {
        delegationId: requireNonEmptyString(p.delegationId, 'delegationId'),
        sourceMandateId: requireNonEmptyString(p.sourceMandateId, 'sourceMandateId'),
        childMandateId: requireNonEmptyString(p.childMandateId, 'childMandateId'),
        delegatorPrincipalId: requireNonEmptyString(p.delegatorPrincipalId, 'delegatorPrincipalId'),
        delegateePrincipalId: requireNonEmptyString(p.delegateePrincipalId, 'delegateePrincipalId'),
        depth: requireNonNegativeInt(p.depth, 'depth'),
      };

    case 'DelegationRevoked':
      return {
        delegationId: requireNonEmptyString(p.delegationId, 'delegationId'),
        ...(p.reason === undefined ? {} : { reason: requireNonEmptyString(p.reason, 'reason') }),
      };

    case 'AgendaCreated':
      return {
        agendaId: requireNonEmptyString(p.agendaId, 'agendaId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        revision: requirePositiveInt(p.revision, 'revision'),
        status: requireEnum(p.status, ['draft', 'frozen'], 'status'),
        contentHash: requireSha256(p.contentHash, 'contentHash'),
        ...(p.createdBy === undefined ? {} : { createdBy: requireNonEmptyString(p.createdBy, 'createdBy') }),
        ...(p.supersedesAgendaId === undefined ? {} : { supersedesAgendaId: requireNullableString(p.supersedesAgendaId, 'supersedesAgendaId') }),
      };

    case 'AgendaItemAdded':
      return {
        agendaId: requireNonEmptyString(p.agendaId, 'agendaId'),
        agendaItemId: requireNonEmptyString(p.agendaItemId, 'agendaItemId'),
        sequence: requirePositiveInt(p.sequence, 'sequence'),
        title: requireNonEmptyString(p.title, 'title'),
        description: requireNullableString(p.description, 'description'),
        itemType: requireEnum(p.itemType, ['report', 'discussion', 'deliberation', 'vote'], 'itemType'),
        ...(p.proposalId === undefined ? {} : { proposalId: requireNullableString(p.proposalId, 'proposalId') }),
      };

    case 'AgendaItemReordered':
      return {
        agendaId: requireNonEmptyString(p.agendaId, 'agendaId'),
        order: requireOrderedStringArray(p.order, 'order'),
      };

    case 'AgendaFrozen':
      return {
        agendaId: requireNonEmptyString(p.agendaId, 'agendaId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        contentHash: requireSha256(p.contentHash, 'contentHash'),
      };

    case 'AgendaAmended':
      return {
        agendaId: requireNonEmptyString(p.agendaId, 'agendaId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        supersedesAgendaId: requireNonEmptyString(p.supersedesAgendaId, 'supersedesAgendaId'),
        revision: requirePositiveInt(p.revision, 'revision'),
        contentHash: requireSha256(p.contentHash, 'contentHash'),
        ...(p.createdBy === undefined ? {} : { createdBy: requireNonEmptyString(p.createdBy, 'createdBy') }),
      };

    case 'ResolutionIssued':
      return {
        resolutionId: requireNonEmptyString(p.resolutionId, 'resolutionId'),
        decisionId: requireNonEmptyString(p.decisionId, 'decisionId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        agendaItemId: requireNullableString(p.agendaItemId, 'agendaItemId'),
        title: requireNonEmptyString(p.title, 'title'),
        body: requireNonEmptyString(p.body, 'body'),
        contentHash: requireSha256(p.contentHash, 'contentHash'),
        version: requirePositiveInt(p.version, 'version'),
        ...(p.createdBy === undefined ? {} : { createdBy: requireNonEmptyString(p.createdBy, 'createdBy') }),
        ...(p.supersedesResolutionId === undefined ? {} : { supersedesResolutionId: requireNullableString(p.supersedesResolutionId, 'supersedesResolutionId') }),
      };

    case 'ResolutionSuperseded':
      return {
        resolutionId: requireNonEmptyString(p.resolutionId, 'resolutionId'),
        reason: requireNonEmptyString(p.reason, 'reason'),
      };

    default:
      throw domainError(ORG_ERROR.INVALID_INPUT, `未知事件类型：${String(eventType)}`, { eventType });
  }
}

/** 判断事件类型是否属于 POC-02 目录。 */
export function isKnownEventType(eventType) {
  return EVENT_TYPES.includes(eventType);
}

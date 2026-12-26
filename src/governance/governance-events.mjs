// Governance 事件目录与 payload 校验（POC-05）。
//
// 沿用 POC-02/03 的做法：事件一旦落库就是历史事实，
// 不合法的 payload 必须在写入前被拒绝，而不是等重建投影时才炸。
//
// 每个事件都有明确语义，不使用万能 EntityUpdated。

import { govError, GOV_ERROR } from './governance-errors.mjs';

/** 治理事件结构版本。POC-05 引入。 */
export const GOVERNANCE_EVENT_SCHEMA_VERSION = 4;

export const MEETING_STATUSES = Object.freeze(['scheduled', 'open', 'closed', 'cancelled']);
export const PROPOSAL_STATUSES = Object.freeze(['submitted', 'voting', 'decided', 'withdrawn', 'deferred']);
export const VOTE_OUTCOMES = Object.freeze(['adopted', 'rejected', 'no_quorum']);
export const MINUTES_STATUSES = Object.freeze(['draft', 'approved']);
export const DECISION_OUTCOMES = Object.freeze(['adopted', 'rejected', 'no_quorum']);

/** 治理事件类型（POC-05 新增 15 类）。 */
export const GOVERNANCE_EVENT_TYPES = Object.freeze([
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
]);

const GOVERNANCE_EVENT_SET = new Set(GOVERNANCE_EVENT_TYPES);

export function isGovernanceEventType(eventType) {
  return GOVERNANCE_EVENT_SET.has(eventType);
}

// ---- 字段校验辅助 ----

const MAX_TEXT_LENGTH = 20000;
const MAX_SHORT_TEXT = 500;
const MAX_ARRAY_LENGTH = 5000;

function requireNonEmptyString(value, field, maxLength = MAX_SHORT_TEXT) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是非空字符串`, { field });
  }
  if (value.length > maxLength) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 超过长度上限 ${maxLength}`, {
      field, length: value.length,
    });
  }
  return value;
}

function requireText(value, field) {
  if (typeof value !== 'string') {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是字符串`, { field });
  }
  if (value.length > MAX_TEXT_LENGTH) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 超过长度上限 ${MAX_TEXT_LENGTH}`, {
      field, length: value.length,
    });
  }
  return value;
}

function requireNullableString(value, field) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是字符串或 null`, { field });
  }
  return value;
}

function requireIsoString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是 ISO 时间字符串`, { field });
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 不是合法时间：${value}`, { field, value });
  }
  return new Date(ms).toISOString();
}

function requireNullableIsoString(value, field) {
  if (value === null || value === undefined) return null;
  return requireIsoString(value, field);
}

function requireEnum(value, allowed, field) {
  if (!allowed.includes(value)) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是 ${allowed.join(' / ')} 之一`, {
      field, value,
    });
  }
  return value;
}

function requirePositiveInt(value, field) {
  if (!Number.isInteger(value) || value < 1) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是正整数`, { field, value });
  }
  return value;
}

function requireNonNegativeInt(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是非负整数`, { field, value });
  }
  return value;
}

function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是布尔值`, { field, value });
  }
  return value;
}

function requireStringArray(value, field, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是数组`, { field });
  }
  if (!allowEmpty && value.length === 0) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 不得为空数组`, { field });
  }
  if (value.length > MAX_ARRAY_LENGTH) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 超过数组长度上限 ${MAX_ARRAY_LENGTH}`, {
      field, length: value.length,
    });
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw govError(GOV_ERROR.INVALID_INPUT, `${field} 的每一项都必须是非空字符串`, { field });
    }
    out.push(item);
  }
  if (new Set(out).size !== out.length) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 不得包含重复项`, { field });
  }
  return out.sort();
}

function requireSha256(value, field) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw govError(GOV_ERROR.INVALID_INPUT, `${field} 必须是 64 位小写十六进制 SHA-256`, { field });
  }
  return value;
}

/**
 * mandateIntent 的校验复用 POC-03 的 Mandate 语义。
 * 这里做结构校验；真正的签发仍要经过 Mandate Service 的完整校验。
 */
function requireMandateIntent(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, 'mandateIntent 必须是对象或 null');
  }
  const v = value;
  return {
    granteePrincipalId: requireNonEmptyString(v.granteePrincipalId, 'mandateIntent.granteePrincipalId'),
    membershipId: requireNonEmptyString(v.membershipId, 'mandateIntent.membershipId'),
    basisRoleAssignmentId: requireNullableString(v.basisRoleAssignmentId, 'mandateIntent.basisRoleAssignmentId'),
    actions: requireStringArray(v.actions, 'mandateIntent.actions'),
    toolIds: requireStringArray(v.toolIds, 'mandateIntent.toolIds', { allowEmpty: true }),
    resourceScope: requireResourceScope(v.resourceScope),
    constraints: requireConstraints(v.constraints),
    validFrom: requireIsoString(v.validFrom, 'mandateIntent.validFrom'),
    expiresAt: requireIsoString(v.expiresAt, 'mandateIntent.expiresAt'),
    delegable: requireBoolean(v.delegable, 'mandateIntent.delegable'),
    maxDelegationDepth: requireNonNegativeInt(v.maxDelegationDepth, 'mandateIntent.maxDelegationDepth'),
  };
}

function requireResourceScope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, 'resourceScope 必须是对象');
  }
  const allowed = new Set(['resourceTypes', 'resourceIds', 'dataDomains', 'sourceIds', 'projectIds']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, `resourceScope 含未知字段：${key}`, { field: key });
    }
  }
  const out = {};
  for (const key of ['resourceTypes', 'resourceIds', 'dataDomains', 'sourceIds', 'projectIds']) {
    if (value[key] === undefined) {
      if (key === 'resourceTypes' || key === 'resourceIds' || key === 'dataDomains') out[key] = [];
      continue;
    }
    const arr = value[key] ?? [];
    if (!Array.isArray(arr)) {
      throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, `resourceScope.${key} 必须是数组`);
    }
    for (const item of arr) {
      if (typeof item !== 'string' || item.trim() === '') {
        throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, `resourceScope.${key} 的项必须是非空字符串`);
      }
      // 禁止通配符
      if (item === '*' || item.includes('*')) {
        throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, `resourceScope.${key} 不允许通配符：${item}`);
      }
    }
    out[key] = [...new Set(arr)].sort();
  }
  return out;
}

function requireConstraints(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, 'constraints 必须是对象');
  }
  const allowed = new Set(['maxRisk', 'maxInvocationMs', 'maxOutputBytes', 'networkAllowed']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, `constraints 含未知字段：${key}`, { field: key });
    }
  }
  const maxRisk = requireEnum(value.maxRisk, ['low', 'medium', 'high'], 'constraints.maxRisk');
  const networkAllowed = requireBoolean(value.networkAllowed ?? false, 'constraints.networkAllowed');
  if (networkAllowed) {
    throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, 'constraints.networkAllowed 必须为 false');
  }
  return {
    maxRisk,
    maxInvocationMs: requirePositiveInt(value.maxInvocationMs, 'constraints.maxInvocationMs'),
    maxOutputBytes: requirePositiveInt(value.maxOutputBytes, 'constraints.maxOutputBytes'),
    networkAllowed: false,
  };
}

// ---- 事件 payload 校验 ----

/**
 * 校验并规范化治理事件 payload。
 */
export function validateGovernancePayload(eventType, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw govError(GOV_ERROR.INVALID_INPUT, 'payload 必须是对象');
  }
  const p = payload;

  switch (eventType) {
    case 'MeetingScheduled':
      return {
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        title: requireNonEmptyString(p.title, 'title'),
        description: requireText(p.description ?? '', 'description'),
        scheduledAt: requireNullableIsoString(p.scheduledAt, 'scheduledAt'),
        ruleSetId: requireNonEmptyString(p.ruleSetId, 'ruleSetId'),
        ruleSetVersion: requirePositiveInt(p.ruleSetVersion, 'ruleSetVersion'),
        ruleSetFingerprint: requireSha256(p.ruleSetFingerprint, 'ruleSetFingerprint'),
        createdBy: requireNonEmptyString(p.createdBy, 'createdBy'),
      };

    case 'MeetingOpened': {
      const electorate = requireStringArray(p.electorateMembershipIds, 'electorateMembershipIds');
      if (electorate.length === 0) {
        throw govError(GOV_ERROR.MEETING_EMPTY_ELECTORATE, '会议开启时必须至少有一个有效成员');
      }
      // POC-13：会议开启时绑定议程快照（历史事件无此字段时为 null）
      const agendaId = requireNullableString(p.agendaId, 'agendaId');
      const agendaContentHash = p.agendaContentHash === null || p.agendaContentHash === undefined
        ? null : requireSha256(p.agendaContentHash, 'agendaContentHash');
      if ((agendaId === null) !== (agendaContentHash === null)) {
        throw govError(GOV_ERROR.INVALID_INPUT, 'agendaId 与 agendaContentHash 必须同时提供或同时为空');
      }
      return {
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        electorateMembershipIds: electorate,
        electorateSnapshotHash: requireSha256(p.electorateSnapshotHash, 'electorateSnapshotHash'),
        ruleSetId: requireNonEmptyString(p.ruleSetId, 'ruleSetId'),
        ruleSetVersion: requirePositiveInt(p.ruleSetVersion, 'ruleSetVersion'),
        ruleSetFingerprint: requireSha256(p.ruleSetFingerprint, 'ruleSetFingerprint'),
        ...(agendaId === null ? {} : { agendaId, agendaContentHash }),
      };
    }

    case 'MeetingAttendanceRecorded':
      return {
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        membershipId: requireNonEmptyString(p.membershipId, 'membershipId'),
        principalId: requireNonEmptyString(p.principalId, 'principalId'),
        recordedAt: requireIsoString(p.recordedAt, 'recordedAt'),
      };

    case 'MeetingClosed':
      return {
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        closedAt: requireIsoString(p.closedAt, 'closedAt'),
        ...(p.reason === undefined ? {} : { reason: requireText(p.reason, 'reason') }),
      };

    case 'MeetingCancelled':
      return {
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        cancelledAt: requireIsoString(p.cancelledAt, 'cancelledAt'),
        ...(p.reason === undefined ? {} : { reason: requireText(p.reason, 'reason') }),
      };

    case 'ProposalSubmitted':
      return {
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        proposerPrincipalId: requireNonEmptyString(p.proposerPrincipalId, 'proposerPrincipalId'),
        proposerMembershipId: requireNonEmptyString(p.proposerMembershipId, 'proposerMembershipId'),
        title: requireNonEmptyString(p.title, 'title'),
        description: requireText(p.description ?? '', 'description'),
        proposalType: requireNonEmptyString(p.proposalType ?? 'general', 'proposalType'),
        mandateIntent: requireMandateIntent(p.mandateIntent),
        revision: requirePositiveInt(p.revision, 'revision'),
      };

    case 'ProposalAmended':
      return {
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        revision: requirePositiveInt(p.revision, 'revision'),
        title: requireNonEmptyString(p.title, 'title'),
        description: requireText(p.description ?? '', 'description'),
        mandateIntent: requireMandateIntent(p.mandateIntent),
        amendedBy: requireNonEmptyString(p.amendedBy, 'amendedBy'),
      };

    case 'ProposalWithdrawn':
      return {
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        withdrawnBy: requireNonEmptyString(p.withdrawnBy, 'withdrawnBy'),
        ...(p.reason === undefined ? {} : { reason: requireText(p.reason, 'reason') }),
      };

    case 'ProposalDeferred':
      return {
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        deferredBy: requireNonEmptyString(p.deferredBy, 'deferredBy'),
        ...(p.reason === undefined ? {} : { reason: requireText(p.reason, 'reason') }),
      };

    case 'VoteOpened':
      return {
        voteId: requireNonEmptyString(p.voteId, 'voteId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        ruleSetId: requireNonEmptyString(p.ruleSetId, 'ruleSetId'),
        ruleSetVersion: requirePositiveInt(p.ruleSetVersion, 'ruleSetVersion'),
        ruleSetFingerprint: requireSha256(p.ruleSetFingerprint, 'ruleSetFingerprint'),
        eligibleMembershipIds: requireStringArray(p.eligibleMembershipIds, 'eligibleMembershipIds'),
        attendingMembershipIds: requireStringArray(
          p.attendingMembershipIds, 'attendingMembershipIds', { allowEmpty: true },
        ),
        quorumRequired: requireNonNegativeInt(p.quorumRequired, 'quorumRequired'),
        proposalRevision: requirePositiveInt(p.proposalRevision, 'proposalRevision'),
        openedAt: requireIsoString(p.openedAt, 'openedAt'),
      };

    case 'VoteCast':
      return {
        voteId: requireNonEmptyString(p.voteId, 'voteId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        membershipId: requireNonEmptyString(p.membershipId, 'membershipId'),
        principalId: requireNonEmptyString(p.principalId, 'principalId'),
        choice: requireEnum(p.choice, ['for', 'against', 'abstain'], 'choice'),
        castAt: requireIsoString(p.castAt, 'castAt'),
      };

    case 'VoteClosed':
      return {
        voteId: requireNonEmptyString(p.voteId, 'voteId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        outcome: requireEnum(p.outcome, VOTE_OUTCOMES, 'outcome'),
        quorumRequired: requireNonNegativeInt(p.quorumRequired, 'quorumRequired'),
        quorumAchieved: requireBoolean(p.quorumAchieved, 'quorumAchieved'),
        forCount: requireNonNegativeInt(p.forCount, 'forCount'),
        againstCount: requireNonNegativeInt(p.againstCount, 'againstCount'),
        abstainCount: requireNonNegativeInt(p.abstainCount, 'abstainCount'),
        attendingCount: requireNonNegativeInt(p.attendingCount, 'attendingCount'),
        eligibleCount: requireNonNegativeInt(p.eligibleCount, 'eligibleCount'),
        closedAt: requireIsoString(p.closedAt, 'closedAt'),
      };

    case 'DecisionRecorded':
      return {
        decisionId: requireNonEmptyString(p.decisionId, 'decisionId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        proposalId: requireNonEmptyString(p.proposalId, 'proposalId'),
        voteId: requireNonEmptyString(p.voteId, 'voteId'),
        committeeId: requireNonEmptyString(p.committeeId, 'committeeId'),
        outcome: requireEnum(p.outcome, DECISION_OUTCOMES, 'outcome'),
        ruleSetId: requireNonEmptyString(p.ruleSetId, 'ruleSetId'),
        ruleSetVersion: requirePositiveInt(p.ruleSetVersion, 'ruleSetVersion'),
        ruleSetFingerprint: requireSha256(p.ruleSetFingerprint, 'ruleSetFingerprint'),
        proposalRevision: requirePositiveInt(p.proposalRevision, 'proposalRevision'),
        tally: requireTally(p.tally),
        recordedAt: requireIsoString(p.recordedAt, 'recordedAt'),
      };

    case 'MeetingMinutesDrafted':
      return {
        minutesId: requireNonEmptyString(p.minutesId, 'minutesId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        version: requirePositiveInt(p.version, 'version'),
        content: requireText(p.content, 'content'),
        contentHash: requireSha256(p.contentHash, 'contentHash'),
        referencedEventIds: requireStringArray(p.referencedEventIds ?? [], 'referencedEventIds', { allowEmpty: true }),
        decisionIds: requireStringArray(p.decisionIds ?? [], 'decisionIds', { allowEmpty: true }),
        // POC-13：Minutes 与 Agenda / AgendaItem / Proposal / Resolution 的正式关联（历史事件为空）
        agendaId: requireNullableString(p.agendaId, 'agendaId'),
        agendaItemIds: requireStringArray(p.agendaItemIds ?? [], 'agendaItemIds', { allowEmpty: true }),
        proposalIds: requireStringArray(p.proposalIds ?? [], 'proposalIds', { allowEmpty: true }),
        resolutionIds: requireStringArray(p.resolutionIds ?? [], 'resolutionIds', { allowEmpty: true }),
        supersedesMinutesId: requireNullableString(p.supersedesMinutesId, 'supersedesMinutesId'),
        createdBy: requireNonEmptyString(p.createdBy, 'createdBy'),
      };

    case 'MeetingMinutesApproved':
      return {
        minutesId: requireNonEmptyString(p.minutesId, 'minutesId'),
        meetingId: requireNonEmptyString(p.meetingId, 'meetingId'),
        approvedBy: requireNonEmptyString(p.approvedBy, 'approvedBy'),
        approvedAt: requireIsoString(p.approvedAt, 'approvedAt'),
      };

    default:
      throw govError(GOV_ERROR.INVALID_INPUT, `未知治理事件类型：${String(eventType)}`, { eventType });
  }
}

function requireTally(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw govError(GOV_ERROR.INVALID_INPUT, 'tally 必须是对象');
  }
  return {
    forCount: requireNonNegativeInt(value.forCount, 'tally.forCount'),
    againstCount: requireNonNegativeInt(value.againstCount, 'tally.againstCount'),
    abstainCount: requireNonNegativeInt(value.abstainCount, 'tally.abstainCount'),
    attendingCount: requireNonNegativeInt(value.attendingCount, 'tally.attendingCount'),
    eligibleCount: requireNonNegativeInt(value.eligibleCount, 'tally.eligibleCount'),
    quorumRequired: requireNonNegativeInt(value.quorumRequired, 'tally.quorumRequired'),
    quorumAchieved: requireBoolean(value.quorumAchieved, 'tally.quorumAchieved'),
  };
}

/** 计算选举人名单的确定性 Hash（排序后拼接）。 */
export function electorateSnapshotHash(membershipIds) {
  const sorted = [...membershipIds].sort();
  // 用简单稳定的字符串拼接再交给调用方的 sha256；这里只负责规范化
  return sorted.join('\n');
}

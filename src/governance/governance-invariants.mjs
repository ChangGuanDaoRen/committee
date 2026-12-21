// Governance 领域不变量（POC-05）。
//
// 集中管理跨实体的规则，避免散落在服务层各处。
// 全部是纯函数：输入快照 + 参数，输出判定或抛错。

import crypto from 'node:crypto';
import { govError, GOV_ERROR } from './governance-errors.mjs';
import { quorumRequiredFor } from './policy/tally-engine.mjs';

/** 计算选举人名单的确定性 Hash（SHA-256）。 */
export function electorateSnapshotHash(membershipIds) {
  const sorted = [...membershipIds].sort();
  return crypto.createHash('sha256').update(sorted.join('\n')).digest('hex');
}

/** 计算纪要内容 Hash。 */
export function minutesContentHash(content) {
  return crypto.createHash('sha256').update(String(content), 'utf8').digest('hex');
}

/** 取某委员会当前有效成员的 Membership ID（排序后返回，保证确定性）。 */
export function activeElectorateOf(snapshot, committeeId) {
  const ids = snapshot.memberships
    .filter((m) => m.committee_id === committeeId && m.status === 'active')
    .map((m) => m.membership_id);
  return [...new Set(ids)].sort();
}

/** 找 Meeting，找不到抛错。 */
export function requireMeeting(snapshot, meetingId) {
  const meeting = snapshot.meetings.find((m) => m.meeting_id === meetingId);
  if (!meeting) {
    throw govError(GOV_ERROR.MEETING_NOT_FOUND, `会议不存在：${meetingId}`, { meetingId });
  }
  return meeting;
}

/** 找 Proposal，找不到抛错。 */
export function requireProposal(snapshot, proposalId) {
  const proposal = snapshot.proposals.find((p) => p.proposal_id === proposalId);
  if (!proposal) {
    throw govError(GOV_ERROR.PROPOSAL_NOT_FOUND, `提案不存在：${proposalId}`, { proposalId });
  }
  return proposal;
}

/** 找 Vote，找不到抛错。 */
export function requireVote(snapshot, voteId) {
  const vote = snapshot.votes.find((v) => v.vote_id === voteId);
  if (!vote) {
    throw govError(GOV_ERROR.VOTE_NOT_FOUND, `表决不存在：${voteId}`, { voteId });
  }
  return vote;
}

/** 找 Decision，找不到抛错。 */
export function requireDecision(snapshot, decisionId) {
  const decision = snapshot.decisions.find((d) => d.decision_id === decisionId);
  if (!decision) {
    throw govError(GOV_ERROR.DECISION_NOT_FOUND, `决议不存在：${decisionId}`, { decisionId });
  }
  return decision;
}

/** 会议必须处于 open 状态才能继续议事。 */
export function assertMeetingOpen(meeting) {
  if (meeting.status === 'closed') {
    throw govError(GOV_ERROR.MEETING_CLOSED, `会议已关闭：${meeting.meeting_id}`, {
      meetingId: meeting.meeting_id,
    });
  }
  if (meeting.status === 'cancelled') {
    throw govError(GOV_ERROR.MEETING_CANCELLED, `会议已取消：${meeting.meeting_id}`, {
      meetingId: meeting.meeting_id,
    });
  }
  if (meeting.status !== 'open') {
    throw govError(GOV_ERROR.MEETING_INVALID_STATE, `会议状态不允许该操作：${meeting.status}`, {
      meetingId: meeting.meeting_id, status: meeting.status,
    });
  }
  return true;
}

/** 会议状态转换合法性。 */
export const MEETING_TRANSITIONS = Object.freeze({
  scheduled: ['open', 'cancelled'],
  open: ['closed'],
  closed: [],
  cancelled: [],
});

export function assertMeetingTransition(from, to) {
  const allowed = MEETING_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw govError(
      GOV_ERROR.MEETING_INVALID_STATE,
      `非法会议状态转换：${from} → ${to}`,
      { from, to },
    );
  }
  return true;
}

/** 取会议的冻结选举人名单。 */
export function frozenElectorateOf(meeting) {
  if (!meeting.electorate_json) return [];
  try {
    const parsed = JSON.parse(meeting.electorate_json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 取某会议已登记出席的 Membership ID（排序）。 */
export function attendingMembershipIdsOf(snapshot, meetingId) {
  const ids = snapshot.attendances
    .filter((a) => a.meeting_id === meetingId)
    .map((a) => a.membership_id);
  return [...new Set(ids)].sort();
}

/** 取某 Vote 的全部选票（按 membershipId 排序，保证确定性）。 */
export function ballotsOf(snapshot, voteId) {
  return snapshot.ballots
    .filter((b) => b.vote_id === voteId)
    .map((b) => ({ membershipId: b.membership_id, choice: b.choice }))
    .sort((a, b) => a.membershipId.localeCompare(b.membershipId));
}

/**
 * 校验 Proposal 的 mandateIntent 与实际签发参数完全一致。
 *
 * 这是 Decision → Mandate 的核心约束：决议通过的授权意图不能被「顺手扩大」。
 */
export function assertIntentMatchesMandate(intent, candidate) {
  if (!intent) {
    throw govError(GOV_ERROR.PROPOSAL_INTENT_INVALID, '该决议对应的提案没有 mandateIntent，不能据此签发授权');
  }
  const checks = [
    ['granteePrincipalId', intent.granteePrincipalId, candidate.granteePrincipalId],
    ['membershipId', intent.membershipId, candidate.membershipId],
    ['basisRoleAssignmentId', intent.basisRoleAssignmentId ?? null, candidate.basisRoleAssignmentId ?? null],
    ['validFrom', intent.validFrom, candidate.validFrom],
    ['expiresAt', intent.expiresAt, candidate.expiresAt],
    ['delegable', intent.delegable, candidate.delegable],
    ['maxDelegationDepth', intent.maxDelegationDepth, candidate.maxDelegationDepth],
  ];
  for (const [field, expected, actual] of checks) {
    if (expected !== actual) {
      throw govError(
        GOV_ERROR.PROPOSAL_INTENT_INVALID,
        `决议授权意图与待签发 Mandate 不一致：${field}（意图 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`,
        { field, expected, actual },
      );
    }
  }

  // 数组比较：排序后逐项相等
  const arrayChecks = [
    ['actions', intent.actions, candidate.actions],
    ['toolIds', intent.toolIds, candidate.toolIds],
  ];
  for (const [field, expected, actual] of arrayChecks) {
    const a = [...(expected ?? [])].sort();
    const b = [...(actual ?? [])].sort();
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      throw govError(
        GOV_ERROR.PROPOSAL_INTENT_INVALID,
        `决议授权意图与待签发 Mandate 不一致：${field}`,
        { field, expected: a, actual: b },
      );
    }
  }

  // 结构化比较：resourceScope 与 constraints 的每个维度
  const scopeFields = ['resourceTypes', 'resourceIds', 'dataDomains'];
  for (const key of scopeFields) {
    const a = [...(intent.resourceScope?.[key] ?? [])].sort();
    const b = [...(candidate.resourceScope?.[key] ?? [])].sort();
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      throw govError(
        GOV_ERROR.PROPOSAL_INTENT_INVALID,
        `决议授权意图与待签发 Mandate 不一致：resourceScope.${key}`,
        { field: `resourceScope.${key}`, expected: a, actual: b },
      );
    }
  }
  const constraintFields = ['maxRisk', 'maxInvocationMs', 'maxOutputBytes', 'networkAllowed'];
  for (const key of constraintFields) {
    const expected = intent.constraints?.[key];
    const actual = candidate.constraints?.[key];
    if (expected !== actual) {
      throw govError(
        GOV_ERROR.PROPOSAL_INTENT_INVALID,
        `决议授权意图与待签发 Mandate 不一致：constraints.${key}`,
        { field: `constraints.${key}`, expected, actual },
      );
    }
  }
  return true;
}

/** 计算某 Vote 的法定人数门槛。 */
export function quorumRequiredOf(eligibleMembershipIds) {
  return quorumRequiredFor(eligibleMembershipIds.length);
}

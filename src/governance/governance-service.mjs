// Governance 领域服务（POC-05）。
//
// 职责：把会议 / 出席 / 提案 / 表决 / 决议 / 纪要组织成可验证的组织事实。
//
// 硬约束：
// 1. 所有写入走 store.appendEvents，不直接改投影。
// 2. 用 readSnapshot() 取一致性快照，用该快照 revision 提交。
// 3. 身份（principalId）由调用方传入的 actorContext 派生，不接受请求参数自报。
// 4. 票数由服务端从 VoteCast 事件重算，不接受调用方传入 tally。
// 5. 关联对象必须同委员会；跨委员会一律拒绝。

import crypto from 'node:crypto';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { validateGovernancePayload } from './governance-events.mjs';
import { govError, GOV_ERROR } from './governance-errors.mjs';
import { agendaContentHash } from './organization-model-service.mjs';
import {
  electorateSnapshotHash, minutesContentHash, activeElectorateOf,
  requireMeeting, requireProposal, requireVote, requireDecision,
  assertMeetingOpen, assertMeetingTransition,
  frozenElectorateOf, attendingMembershipIdsOf, ballotsOf,
  assertIntentMatchesMandate,
} from './governance-invariants.mjs';
import { tallyVote, quorumRequiredFor } from './policy/tally-engine.mjs';

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 创建 Governance 服务。
 *
 * @param {object} deps
 * @param {object} deps.store Org Store
 * @param {object} deps.ruleRegistry Rule Registry
 * @param {function} deps.now
 */
export function createGovernanceService({ store, ruleRegistry, now = () => Date.now() }) {
  function nowIso() { return new Date(now()).toISOString(); }

  /** 统一的事件写入入口：校验 payload + 用快照 revision 提交。 */
  function appendOne(eventType, payload, { actorRef, expectedRevision, idempotencyKey = null }) {
    const validated = validateGovernancePayload(eventType, payload);
    const result = store.appendEvents([{
      eventType,
      payload: validated,
      actorRef,
      expectedRevision,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }]);
    return result.events[0];
  }

  function appendMany(inputs, { expectedRevision }) {
    const prepared = inputs.map((i) => ({
      eventType: i.eventType,
      payload: validateGovernancePayload(i.eventType, i.payload),
      actorRef: i.actorRef,
      ...(i.idempotencyKey ? { idempotencyKey: i.idempotencyKey } : {}),
    }));
    const result = store.appendEvents(prepared, { expectedRevision });
    return result.events;
  }

  // -------------------------------------------------------------------------
  // Meeting
  // -------------------------------------------------------------------------

  function scheduleMeeting({
    actorContext, committeeId, title, description = '', scheduledAt = null,
    ruleSetId, ruleSetVersion, ruleSetFingerprint,
  }) {
    const snapshot = store.readSnapshot();
    const principalId = actorContext.principalId;

    // 委员会必须存在且 active
    const committee = snapshot.committees.find((c) => c.committee_id === committeeId);
    if (!committee) {
      throw govError(GOV_ERROR.COMMITTEE_SCOPE_MISMATCH, `委员会不存在：${committeeId}`, { committeeId });
    }
    if (committee.status !== 'active') {
      throw govError(GOV_ERROR.COMMITTEE_SCOPE_MISMATCH, `委员会已归档：${committeeId}`, { committeeId });
    }

    // 规则必须存在、可用、指纹一致
    const ruleEntry = ruleRegistry.resolveForUse({ ruleSetId, ruleSetVersion, ruleSetFingerprint });
    if (!ruleEntry) {
      throw govError(GOV_ERROR.RULESET_NOT_FOUND, `治理规则不可用：${ruleSetId}@${ruleSetVersion}`);
    }

    const meetingId = newId('mtg');
    const event = appendOne('MeetingScheduled', {
      meetingId,
      committeeId,
      title,
      description,
      scheduledAt,
      ruleSetId: ruleEntry.ruleSet.ruleSetId,
      ruleSetVersion: ruleEntry.ruleSet.ruleSetVersion,
      ruleSetFingerprint: ruleEntry.fingerprint,
      createdBy: `principal:${principalId}`,
    }, {
      actorRef: `principal:${principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `meeting:${meetingId}`,
    });
    return { meetingId, event };
  }

  function openMeeting({ actorContext, meetingId }) {
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    if (meeting.status === 'open') {
      throw govError(GOV_ERROR.MEETING_ALREADY_OPEN, `会议已经开启：${meetingId}`, { meetingId });
    }
    assertMeetingTransition(meeting.status, 'open');

    // 冻结当时的有效成员名单
    const electorate = activeElectorateOf(snapshot, meeting.committee_id);
    if (electorate.length === 0) {
      throw govError(GOV_ERROR.MEETING_EMPTY_ELECTORATE, `委员会没有有效成员，无法开启会议：${meeting.committee_id}`);
    }
    // 规则必须仍可用且指纹一致（防止中途换规则）
    ruleRegistry.resolveForUse({
      ruleSetId: meeting.rule_set_id,
      ruleSetVersion: meeting.rule_set_version,
      ruleSetFingerprint: meeting.rule_set_fingerprint,
    });

    // POC-13：会议开启时绑定议程快照（与选举人冻结同一机制）
    const actorRef = `principal:${actorContext.principalId}`;
    const latestAgenda = snapshot.agendas
      .filter((a) => a.meeting_id === meetingId)
      .sort((a, b) => b.revision - a.revision)[0] ?? null;
    let agendaId = null;
    let agendaContentHashValue = null;
    const preEvents = [];
    if (latestAgenda) {
      const items = snapshot.agendaItems
        .filter((i) => i.agenda_id === latestAgenda.agenda_id)
        .sort((a, b) => a.sequence - b.sequence);
      const computedHash = agendaContentHash(items);
      if (latestAgenda.status === 'draft') {
        agendaId = latestAgenda.agenda_id;
        agendaContentHashValue = computedHash;
        preEvents.push({
          eventType: 'AgendaFrozen',
          payload: { agendaId, meetingId, contentHash: computedHash },
          actorRef,
          idempotencyKey: `agenda-frozen:${agendaId}`,
        });
      } else if (latestAgenda.status === 'frozen') {
        if (latestAgenda.content_hash && latestAgenda.content_hash !== computedHash) {
          throw govError(GOV_ERROR.INVALID_INPUT, `已冻结议程内容与 Hash 不一致：${latestAgenda.agenda_id}`);
        }
        agendaId = latestAgenda.agenda_id;
        agendaContentHashValue = latestAgenda.content_hash ?? computedHash;
      }
    }

    const openedPayload = validateGovernancePayload('MeetingOpened', {
      meetingId,
      electorateMembershipIds: electorate,
      electorateSnapshotHash: electorateSnapshotHash(electorate),
      ruleSetId: meeting.rule_set_id,
      ruleSetVersion: meeting.rule_set_version,
      ruleSetFingerprint: meeting.rule_set_fingerprint,
      ...(agendaId ? { agendaId, agendaContentHash: agendaContentHashValue } : {}),
    });
    const allInputs = [
      ...preEvents,
      {
        eventType: 'MeetingOpened', payload: openedPayload, actorRef,
        idempotencyKey: `meeting-opened:${meetingId}`,
      },
    ];
    const events = store.appendEvents(allInputs, { expectedRevision: snapshot.revision }).events;
    const event = events[events.length - 1];
    return {
      meetingId, electorate, event,
      agendaId, agendaContentHash: agendaContentHashValue,
    };
  }

  function recordAttendance({ actorContext, meetingId, membershipId }) {
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    assertMeetingOpen(meeting);

    const membership = snapshot.memberships.find((m) => m.membership_id === membershipId);
    if (!membership) {
      throw govError(GOV_ERROR.ATTENDANCE_NOT_ELIGIBLE, `成员关系不存在：${membershipId}`, { membershipId });
    }
    if (membership.committee_id !== meeting.committee_id) {
      throw govError(
        GOV_ERROR.CROSS_COMMITTEE_REFERENCE,
        `成员关系属于委员会 ${membership.committee_id}，不是会议所属 ${meeting.committee_id}`,
        { membershipId, meetingCommittee: meeting.committee_id },
      );
    }
    // 必须与可信身份的 principalId 一致：不允许代签到
    if (membership.principal_id !== actorContext.principalId) {
      throw govError(
        GOV_ERROR.ATTENDANCE_IDENTITY_MISMATCH,
        `成员关系 ${membershipId} 属于 ${membership.principal_id}，与当前身份 ${actorContext.principalId} 不符`,
        { membershipId },
      );
    }
    if (membership.status !== 'active') {
      throw govError(GOV_ERROR.ATTENDANCE_NOT_ELIGIBLE, `成员关系已撤销：${membershipId}`, { membershipId });
    }
    // 必须在冻结名单内
    const electorate = frozenElectorateOf(meeting);
    if (!electorate.includes(membershipId)) {
      throw govError(
        GOV_ERROR.ATTENDANCE_NOT_ELIGIBLE,
        `成员关系不在本次会议冻结的选举人名单内：${membershipId}`,
        { membershipId },
      );
    }
    // 不允许重复签到
    if (snapshot.attendances.some((a) => a.meeting_id === meetingId && a.membership_id === membershipId)) {
      throw govError(GOV_ERROR.ATTENDANCE_DUPLICATE, `已登记过出席：${membershipId}`, { membershipId });
    }

    const event = appendOne('MeetingAttendanceRecorded', {
      meetingId,
      membershipId,
      principalId: membership.principal_id,
      recordedAt: nowIso(),
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `attendance:${meetingId}:${membershipId}`,
    });
    return { meetingId, membershipId, event };
  }

  function closeMeeting({ actorContext, meetingId, reason = null }) {
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    assertMeetingTransition(meeting.status, 'closed');

    const event = appendOne('MeetingClosed', {
      meetingId,
      closedAt: nowIso(),
      ...(reason ? { reason } : {}),
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `meeting-closed:${meetingId}`,
    });
    return { meetingId, event };
  }

  function cancelMeeting({ actorContext, meetingId, reason = null }) {
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    assertMeetingTransition(meeting.status, 'cancelled');

    const event = appendOne('MeetingCancelled', {
      meetingId,
      cancelledAt: nowIso(),
      ...(reason ? { reason } : {}),
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `meeting-cancelled:${meetingId}`,
    });
    return { meetingId, event };
  }

  // -------------------------------------------------------------------------
  // Proposal
  // -------------------------------------------------------------------------

  function submitProposal({
    actorContext, meetingId, title, description = '', proposalType = 'general', mandateIntent = null,
  }) {
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    assertMeetingOpen(meeting);

    const principalId = actorContext.principalId;
    const membership = snapshot.memberships.find(
      (m) => m.principal_id === principalId
        && m.committee_id === meeting.committee_id
        && m.status === 'active',
    );
    if (!membership) {
      throw govError(
        GOV_ERROR.PROPOSAL_NOT_MEMBER,
        `提案人 ${principalId} 不是委员会 ${meeting.committee_id} 的有效成员`,
        { committeeId: meeting.committee_id },
      );
    }

    const proposalId = newId('prp');
    const event = appendOne('ProposalSubmitted', {
      proposalId,
      meetingId,
      committeeId: meeting.committee_id,
      proposerPrincipalId: principalId,
      proposerMembershipId: membership.membership_id,
      title,
      description,
      proposalType,
      mandateIntent,
      revision: 1,
    }, {
      actorRef: `principal:${principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `proposal:${proposalId}`,
    });
    return { proposalId, event };
  }

  function amendProposal({
    actorContext, proposalId, expectedRevision, title, description = '', mandateIntent = null,
  }) {
    const snapshot = store.readSnapshot();
    const proposal = requireProposal(snapshot, proposalId);
    const meeting = requireMeeting(snapshot, proposal.meeting_id);
    assertMeetingOpen(meeting);

    if (proposal.status === 'voting') {
      throw govError(GOV_ERROR.PROPOSAL_ALREADY_VOTING, `提案已进入表决，不能修改：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'withdrawn') {
      throw govError(GOV_ERROR.PROPOSAL_WITHDRAWN, `提案已撤回：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'decided') {
      throw govError(GOV_ERROR.PROPOSAL_ALREADY_DECIDED, `提案已决议：${proposalId}`, { proposalId });
    }
    // 只有提案人本人能修订
    if (proposal.proposer_principal_id !== actorContext.principalId) {
      throw govError(
        GOV_ERROR.PROPOSAL_NOT_MEMBER,
        `只有提案人本人可以修订：${proposal.proposer_principal_id}`,
        { proposalId },
      );
    }
    // revision 必须严格递增
    const nextRevision = proposal.revision + 1;
    if (expectedRevision !== undefined && expectedRevision !== proposal.revision) {
      throw govError(
        GOV_ERROR.PROPOSAL_REVISION_CONFLICT,
        `提案版本冲突：期望 ${expectedRevision}，当前 ${proposal.revision}`,
        { proposalId, expected: expectedRevision, actual: proposal.revision },
      );
    }

    const event = appendOne('ProposalAmended', {
      proposalId,
      revision: nextRevision,
      title,
      description,
      mandateIntent,
      amendedBy: `principal:${actorContext.principalId}`,
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `proposal-amended:${proposalId}:${nextRevision}`,
    });
    return { proposalId, revision: nextRevision, event };
  }

  function withdrawProposal({ actorContext, proposalId, reason = null }) {
    const snapshot = store.readSnapshot();
    const proposal = requireProposal(snapshot, proposalId);
    const meeting = requireMeeting(snapshot, proposal.meeting_id);
    assertMeetingOpen(meeting);

    if (proposal.status === 'voting') {
      throw govError(GOV_ERROR.PROPOSAL_ALREADY_VOTING, `表决已开启，不能撤回提案：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'withdrawn') {
      throw govError(GOV_ERROR.PROPOSAL_WITHDRAWN, `提案已撤回：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'decided') {
      throw govError(GOV_ERROR.PROPOSAL_ALREADY_DECIDED, `提案已决议：${proposalId}`, { proposalId });
    }
    if (proposal.proposer_principal_id !== actorContext.principalId) {
      throw govError(GOV_ERROR.PROPOSAL_NOT_MEMBER, '只有提案人本人可以撤回', { proposalId });
    }

    const event = appendOne('ProposalWithdrawn', {
      proposalId,
      withdrawnBy: `principal:${actorContext.principalId}`,
      ...(reason ? { reason } : {}),
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `proposal-withdrawn:${proposalId}`,
    });
    return { proposalId, event };
  }

  function deferProposal({ actorContext, proposalId, reason = null }) {
    const snapshot = store.readSnapshot();
    const proposal = requireProposal(snapshot, proposalId);
    const meeting = requireMeeting(snapshot, proposal.meeting_id);
    assertMeetingOpen(meeting);

    if (proposal.status === 'voting') {
      throw govError(GOV_ERROR.PROPOSAL_ALREADY_VOTING, '表决已开启，不能延期', { proposalId });
    }
    if (proposal.status === 'deferred') {
      throw govError(GOV_ERROR.PROPOSAL_DEFERRED, `提案已延期：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'decided') {
      throw govError(GOV_ERROR.PROPOSAL_ALREADY_DECIDED, `提案已决议：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'withdrawn') {
      throw govError(GOV_ERROR.PROPOSAL_WITHDRAWN, `提案已撤回：${proposalId}`, { proposalId });
    }

    const event = appendOne('ProposalDeferred', {
      proposalId,
      deferredBy: `principal:${actorContext.principalId}`,
      ...(reason ? { reason } : {}),
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `proposal-deferred:${proposalId}`,
    });
    return { proposalId, event };
  }

  // -------------------------------------------------------------------------
  // Vote
  // -------------------------------------------------------------------------

  function openVote({ actorContext, proposalId }) {
    const snapshot = store.readSnapshot();
    const proposal = requireProposal(snapshot, proposalId);
    const meeting = requireMeeting(snapshot, proposal.meeting_id);
    assertMeetingOpen(meeting);

    if (proposal.committee_id !== meeting.committee_id) {
      throw govError(
        GOV_ERROR.CROSS_COMMITTEE_REFERENCE,
        '提案与会议不属于同一委员会',
        { proposalCommittee: proposal.committee_id, meetingCommittee: meeting.committee_id },
      );
    }
    if (proposal.status === 'withdrawn') {
      throw govError(GOV_ERROR.PROPOSAL_WITHDRAWN, `提案已撤回：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'deferred') {
      throw govError(GOV_ERROR.PROPOSAL_DEFERRED, `提案已延期：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'decided') {
      throw govError(GOV_ERROR.PROPOSAL_ALREADY_DECIDED, `提案已决议：${proposalId}`, { proposalId });
    }
    if (proposal.status === 'voting' || snapshot.votes.some((v) => v.proposal_id === proposalId)) {
      throw govError(
        GOV_ERROR.VOTE_ALREADY_OPEN,
        `该提案已有表决（本阶段一个提案最多开启一次表决）：${proposalId}`,
        { proposalId },
      );
    }

    // 冻结本次表决的选举人与出席人
    const eligible = frozenElectorateOf(meeting);
    const attending = attendingMembershipIdsOf(snapshot, meeting.meeting_id);
    const quorumRequired = quorumRequiredFor(eligible.length);

    // 规则必须与会议一致
    ruleRegistry.resolveForUse({
      ruleSetId: meeting.rule_set_id,
      ruleSetVersion: meeting.rule_set_version,
      ruleSetFingerprint: meeting.rule_set_fingerprint,
    });

    const voteId = newId('vot');
    const event = appendOne('VoteOpened', {
      voteId,
      meetingId: meeting.meeting_id,
      proposalId,
      committeeId: meeting.committee_id,
      ruleSetId: meeting.rule_set_id,
      ruleSetVersion: meeting.rule_set_version,
      ruleSetFingerprint: meeting.rule_set_fingerprint,
      eligibleMembershipIds: eligible,
      attendingMembershipIds: attending,
      quorumRequired,
      proposalRevision: proposal.revision,
      openedAt: nowIso(),
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `vote-opened:${proposalId}`,
    });
    return { voteId, quorumRequired, eligible, attending, event };
  }

  function castVote({ actorContext, voteId, choice }) {
    const snapshot = store.readSnapshot();
    const vote = requireVote(snapshot, voteId);
    if (vote.status !== 'open') {
      throw govError(GOV_ERROR.VOTE_CLOSED, `表决已关闭：${voteId}`, { voteId });
    }
    const meeting = requireMeeting(snapshot, vote.meeting_id);
    assertMeetingOpen(meeting);

    const principalId = actorContext.principalId;
    const membership = snapshot.memberships.find(
      (m) => m.principal_id === principalId
        && m.committee_id === vote.committee_id
        && m.status === 'active',
    );
    if (!membership) {
      throw govError(GOV_ERROR.VOTE_NOT_ELIGIBLE, `投票人不是委员会有效成员：${principalId}`, { voteId });
    }

    const eligible = JSON.parse(vote.eligible_json ?? '[]');
    if (!eligible.includes(membership.membership_id)) {
      throw govError(
        GOV_ERROR.VOTE_NOT_ELIGIBLE,
        `成员关系不在本次表决冻结名单内：${membership.membership_id}`,
        { voteId, membershipId: membership.membership_id },
      );
    }
    const attending = JSON.parse(vote.attending_json ?? '[]');
    if (!attending.includes(membership.membership_id)) {
      throw govError(
        GOV_ERROR.VOTE_NOT_ATTENDING,
        `成员关系没有出席记录，不能投票：${membership.membership_id}`,
        { voteId, membershipId: membership.membership_id },
      );
    }
    // 不允许重复投票（投影主键也保证，但这里先给出稳定错误码）
    if (snapshot.ballots.some((b) => b.vote_id === voteId && b.membership_id === membership.membership_id)) {
      throw govError(
        GOV_ERROR.VOTE_DUPLICATE_BALLOT,
        `已投过票：${membership.membership_id}`,
        { voteId, membershipId: membership.membership_id },
      );
    }

    const event = appendOne('VoteCast', {
      voteId,
      meetingId: vote.meeting_id,
      proposalId: vote.proposal_id,
      membershipId: membership.membership_id,
      principalId: membership.principal_id,
      choice,
      castAt: nowIso(),
    }, {
      actorRef: `principal:${principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `vote-cast:${voteId}:${membership.membership_id}`,
    });
    return { voteId, membershipId: membership.membership_id, choice, event };
  }

  /**
   * 关闭表决并生成 Decision（同批原子提交）。
   *
   * 票数完全由 VoteCast 事件重算；不接受调用方传入任何计票结果。
   */
  function closeVote({ actorContext, voteId }) {
    const snapshot = store.readSnapshot();
    const vote = requireVote(snapshot, voteId);
    if (vote.status !== 'open') {
      throw govError(GOV_ERROR.VOTE_CLOSED, `表决已关闭：${voteId}`, { voteId });
    }
    const proposal = requireProposal(snapshot, vote.proposal_id);
    const meeting = requireMeeting(snapshot, vote.meeting_id);

    // 已存在决议则拒绝（一个 Proposal 最多一个 Decision）
    if (snapshot.decisions.some((d) => d.proposal_id === vote.proposal_id)) {
      throw govError(
        GOV_ERROR.DECISION_ALREADY_EXISTS,
        `该提案已有决议：${vote.proposal_id}`,
        { proposalId: vote.proposal_id },
      );
    }

    const ruleEntry = ruleRegistry.resolveForUse({
      ruleSetId: vote.rule_set_id,
      ruleSetVersion: vote.rule_set_version,
      ruleSetFingerprint: vote.rule_set_fingerprint,
    });

    const eligible = JSON.parse(vote.eligible_json ?? '[]');
    const attending = JSON.parse(vote.attending_json ?? '[]');
    const ballots = ballotsOf(snapshot, voteId);

    // 确定性计票（纯函数）
    const tally = tallyVote({
      ruleSet: ruleEntry.ruleSet,
      eligibleMembershipIds: eligible,
      attendingMembershipIds: attending,
      ballots,
    });

    const decisionId = newId('dcs');
    const closedAt = nowIso();

    // VoteClosed + DecisionRecorded 必须同批原子提交
    const events = appendMany([
      {
        eventType: 'VoteClosed',
        payload: {
          voteId,
          meetingId: vote.meeting_id,
          proposalId: vote.proposal_id,
          committeeId: vote.committee_id,
          outcome: tally.outcome,
          quorumRequired: tally.quorumRequired,
          quorumAchieved: tally.quorumAchieved,
          forCount: tally.forCount,
          againstCount: tally.againstCount,
          abstainCount: tally.abstainCount,
          attendingCount: tally.attendingCount,
          eligibleCount: tally.eligibleCount,
          closedAt,
        },
        actorRef: `principal:${actorContext.principalId}`,
        idempotencyKey: `vote-closed:${voteId}`,
      },
      {
        eventType: 'DecisionRecorded',
        payload: {
          decisionId,
          meetingId: vote.meeting_id,
          proposalId: vote.proposal_id,
          voteId,
          committeeId: vote.committee_id,
          outcome: tally.outcome,
          ruleSetId: vote.rule_set_id,
          ruleSetVersion: vote.rule_set_version,
          ruleSetFingerprint: vote.rule_set_fingerprint,
          proposalRevision: proposal.revision,
          tally: {
            forCount: tally.forCount,
            againstCount: tally.againstCount,
            abstainCount: tally.abstainCount,
            attendingCount: tally.attendingCount,
            eligibleCount: tally.eligibleCount,
            quorumRequired: tally.quorumRequired,
            quorumAchieved: tally.quorumAchieved,
          },
          recordedAt: closedAt,
        },
        actorRef: `principal:${actorContext.principalId}`,
        idempotencyKey: `decision:${decisionId}`,
      },
    ], { expectedRevision: snapshot.revision });

    return { voteId, decisionId, outcome: tally.outcome, tally, events };
  }

  // -------------------------------------------------------------------------
  // Minutes
  // -------------------------------------------------------------------------

  function draftMinutes({
    actorContext, meetingId, content, referencedEventIds = [], decisionIds = [],
    agendaId = null, agendaItemIds = [], proposalIds = [], resolutionIds = [],
    supersedesMinutesId = null,
  }) {
    const snapshot = store.readSnapshot();
    const meeting = requireMeeting(snapshot, meetingId);
    // 纪要只能在会议关闭后起草（本阶段规则）
    if (meeting.status !== 'closed') {
      throw govError(
        GOV_ERROR.MINUTES_INVALID_STATE,
        `会议尚未关闭，不能起草纪要：${meeting.status}`,
        { meetingId, status: meeting.status },
      );
    }

    // 引用的 Decision 必须存在且属于同一会议
    for (const decisionId of decisionIds) {
      const decision = snapshot.decisions.find((d) => d.decision_id === decisionId);
      if (!decision) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的决议不存在：${decisionId}`, { decisionId });
      }
      if (decision.meeting_id !== meetingId || decision.committee_id !== meeting.committee_id) {
        throw govError(
          GOV_ERROR.MINUTES_REFERENCE_INVALID,
          `引用的决议不属于本会议：${decisionId}`,
          { decisionId, meetingId },
        );
      }
    }
    // POC-13：Minutes 与 Agenda / AgendaItem / Proposal / Resolution 的关联必须真实且同会议同委员会
    if (agendaId) {
      const agenda = snapshot.agendas.find((a) => a.agenda_id === agendaId);
      if (!agenda) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的议程不存在：${agendaId}`, { agendaId });
      }
      if (agenda.meeting_id !== meetingId || agenda.committee_id !== meeting.committee_id) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的议程不属于本会议：${agendaId}`, { agendaId, meetingId });
      }
    }
    for (const agendaItemId of agendaItemIds) {
      const item = snapshot.agendaItems.find((i) => i.agenda_item_id === agendaItemId);
      const itemAgenda = item ? snapshot.agendas.find((a) => a.agenda_id === item.agenda_id) : null;
      if (!item || !itemAgenda) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的议程项不存在：${agendaItemId}`, { agendaItemId });
      }
      if (itemAgenda.meeting_id !== meetingId || itemAgenda.committee_id !== meeting.committee_id) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的议程项不属于本会议：${agendaItemId}`, { agendaItemId, meetingId });
      }
      if (agendaId && item.agenda_id !== agendaId) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `议程项不属于指定议程：${agendaItemId}`, { agendaItemId, agendaId });
      }
    }
    for (const proposalId of proposalIds) {
      const proposal = snapshot.proposals.find((p) => p.proposal_id === proposalId);
      if (!proposal) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的提案不存在：${proposalId}`, { proposalId });
      }
      if (proposal.meeting_id !== meetingId || proposal.committee_id !== meeting.committee_id) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的提案不属于本会议：${proposalId}`, { proposalId, meetingId });
      }
    }
    for (const resolutionId of resolutionIds) {
      const resolution = snapshot.resolutions.find((r) => r.resolution_id === resolutionId);
      if (!resolution) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的正式决议不存在：${resolutionId}`, { resolutionId });
      }
      if (resolution.meeting_id !== meetingId || resolution.committee_id !== meeting.committee_id) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `引用的正式决议不属于本会议：${resolutionId}`, { resolutionId, meetingId });
      }
    }
    // supersedes 必须存在且属于同一会议
    if (supersedesMinutesId) {
      const prior = snapshot.minutes.find((m) => m.minutes_id === supersedesMinutesId);
      if (!prior) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, `被替代的纪要不存在：${supersedesMinutesId}`);
      }
      if (prior.meeting_id !== meetingId) {
        throw govError(GOV_ERROR.MINUTES_REFERENCE_INVALID, '被替代的纪要不属于本会议');
      }
    }

    const existingVersions = snapshot.minutes.filter((m) => m.meeting_id === meetingId);
    const version = existingVersions.length === 0
      ? 1
      : Math.max(...existingVersions.map((m) => m.version)) + 1;

    const minutesId = newId('min');
    const event = appendOne('MeetingMinutesDrafted', {
      minutesId,
      meetingId,
      version,
      content,
      contentHash: minutesContentHash(content),
      referencedEventIds,
      decisionIds,
      agendaId,
      agendaItemIds,
      proposalIds,
      resolutionIds,
      supersedesMinutesId,
      createdBy: `principal:${actorContext.principalId}`,
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `minutes:${minutesId}`,
    });
    return { minutesId, version, contentHash: minutesContentHash(content), event };
  }

  function approveMinutes({ actorContext, minutesId }) {
    const snapshot = store.readSnapshot();
    const minutes = snapshot.minutes.find((m) => m.minutes_id === minutesId);
    if (!minutes) {
      throw govError(GOV_ERROR.MINUTES_NOT_FOUND, `纪要不存在：${minutesId}`, { minutesId });
    }
    if (minutes.status === 'approved') {
      throw govError(GOV_ERROR.MINUTES_ALREADY_APPROVED, `纪要已批准：${minutesId}`, { minutesId });
    }
    // 内容 Hash 必须与内容一致（防止投影被篡改）
    if (minutesContentHash(minutes.content) !== minutes.content_hash) {
      throw govError(GOV_ERROR.MINUTES_HASH_MISMATCH, `纪要内容 Hash 不匹配：${minutesId}`, { minutesId });
    }

    const event = appendOne('MeetingMinutesApproved', {
      minutesId,
      meetingId: minutes.meeting_id,
      approvedBy: `principal:${actorContext.principalId}`,
      approvedAt: nowIso(),
    }, {
      actorRef: `principal:${actorContext.principalId}`,
      expectedRevision: snapshot.revision,
      idempotencyKey: `minutes-approved:${minutesId}`,
    });
    return { minutesId, event };
  }

  // -------------------------------------------------------------------------
  // Decision → Mandate 依据校验
  // -------------------------------------------------------------------------

  /**
   * 校验「用这个 Decision 签发这个 Mandate」是否合法。
   *
   * 只做校验，不签发。真正的签发仍走 Mandate Service + Organization Policy Gate。
   */
  function assertDecisionBasis({ decisionId, mandateCandidate }) {
    const snapshot = store.readSnapshot();
    const decision = requireDecision(snapshot, decisionId);

    if (decision.outcome !== 'adopted') {
      throw govError(
        GOV_ERROR.DECISION_NOT_ADOPTED,
        `决议未通过（${decision.outcome}），不能据此签发授权`,
        { decisionId, outcome: decision.outcome },
      );
    }
    const proposal = requireProposal(snapshot, decision.proposal_id);
    if (proposal.status === 'withdrawn') {
      throw govError(GOV_ERROR.PROPOSAL_WITHDRAWN, '提案已撤回，不能据此签发授权');
    }
    if (!proposal.mandate_intent_json) {
      throw govError(
        GOV_ERROR.PROPOSAL_INTENT_INVALID,
        '该提案没有 mandateIntent，不能据此签发授权',
        { proposalId: proposal.proposal_id },
      );
    }
    const intent = JSON.parse(proposal.mandate_intent_json);

    if (decision.committee_id !== mandateCandidate.committeeId) {
      throw govError(
        GOV_ERROR.COMMITTEE_SCOPE_MISMATCH,
        `决议属于委员会 ${decision.committee_id}，与待签发 Mandate 的 ${mandateCandidate.committeeId} 不一致`,
        { decisionId },
      );
    }
    assertIntentMatchesMandate(intent, mandateCandidate);

    // 该 Decision 是否已被其他 Mandate 占用
    const used = snapshot.mandates.find(
      (m) => m.basis_decision_id === decisionId,
    );
    if (used) {
      throw govError(
        GOV_ERROR.DECISION_ALREADY_USED,
        `该决议已用于签发 Mandate ${used.mandate_id}，不能重复使用`,
        { decisionId, mandateId: used.mandate_id },
      );
    }
    return { decision, proposal, intent };
  }

  return Object.freeze({
    // Meeting
    scheduleMeeting,
    openMeeting,
    recordAttendance,
    closeMeeting,
    cancelMeeting,
    // Proposal
    submitProposal,
    amendProposal,
    withdrawProposal,
    deferProposal,
    // Vote
    openVote,
    castVote,
    closeVote,
    // Minutes
    draftMinutes,
    approveMinutes,
    // Decision → Mandate
    assertDecisionBasis,
  });
}

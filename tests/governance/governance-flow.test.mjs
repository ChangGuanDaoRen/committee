// Governance 领域与授权测试（POC-05）。
//
// 覆盖：会议生命周期、出席、提案、表决、决议、纪要、Decision→Mandate、
// 以及授权矩阵（无授权/跨委员会/伪造身份/撤销后 一律拒绝）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../../src/governance/policy/candidate-simple-majority-v1.mjs';

const GOV_ACTIONS = [
  'governance.meeting.create', 'governance.meeting.open', 'governance.meeting.attendance.record',
  'governance.meeting.close', 'governance.meeting.cancel', 'governance.meeting.read',
  'governance.proposal.submit', 'governance.proposal.amend',
  'governance.proposal.withdraw', 'governance.proposal.defer', 'governance.proposal.read',
  'governance.vote.open', 'governance.vote.cast', 'governance.vote.close', 'governance.vote.read',
  'governance.decision.read',
  'governance.minutes.draft', 'governance.minutes.approve', 'governance.minutes.read',
  'authorization.mandate.issue',
  'tool.invoke.read',
];

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/**
 * 建一个 test_only 组织：root + N 个已授权成员。
 */
async function setup(t, prefix, { memberCount = 3, actions = GOV_ACTIONS } = {}) {
  const dir = tmp(t, prefix);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const members = [];
  for (let i = 1; i <= memberCount; i += 1) {
    const principalId = `p${i}`;
    c.commands.registerPrincipal(rootCtx, { principalId, kind: 'agent', displayName: `P${i}` });
    const membershipId = c.commands.grantMembership(rootCtx, {
      principalId, committeeId: seed.committeeId,
    }).payload.membershipId;
    const mandate = c.commands.issueMandate(rootCtx, {
      granteePrincipalId: principalId,
      committeeId: seed.committeeId,
      membershipId,
      actions,
      toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['demo', 'committee'], resourceIds: [], dataDomains: [] },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 3600000).toISOString(),
    });
    members.push({
      principalId, membershipId, mandateId: mandate.payload.mandateId,
      ctx: await c.authenticator.authenticate({ principalId }),
    });
  }
  return { c, dir, seed, rootCtx, members };
}

function scheduleAndOpen(c, seed, actor, title = '测试会议') {
  const mt = c.governance.scheduleMeeting(actor.ctx, {
    committeeId: seed.committeeId, title,
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  c.governance.openMeeting(actor.ctx, { meetingId: mt.meetingId });
  return mt.meetingId;
}

function makeIntent(members, over = {}) {
  const now = Date.now();
  return {
    granteePrincipalId: members[0].principalId,
    membershipId: members[0].membershipId,
    basisRoleAssignmentId: null,
    actions: ['tool.invoke.read'],
    toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 600000).toISOString(),
    delegable: false,
    maxDelegationDepth: 0,
    ...over,
  };
}

// ---- Meeting ----

test('GV1：创建会议并冻结选举人', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv1-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  const meeting = c.governance.getMeeting(members[0].ctx, meetingId);
  assert.equal(meeting.status, 'open');
  const electorate = JSON.parse(meeting.electorate_json);
  // 4 = 3 个成员 + bootstrap 的 root 成员
  assert.equal(electorate.length, 4);
  assert.match(meeting.electorate_snapshot_hash, /^[0-9a-f]{64}$/);
});

test('GV2：重复开启会议被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv2-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  assert.throws(() => c.governance.openMeeting(members[0].ctx, { meetingId }),
    (e) => e.code === 'GOVERNANCE_MEETING_ALREADY_OPEN');
});

test('GV3：已取消会议不能开启', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv3-');
  const mt = c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: seed.committeeId, title: '待取消',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  c.governance.cancelMeeting(members[0].ctx, { meetingId: mt.meetingId });
  assert.throws(() => c.governance.openMeeting(members[0].ctx, { meetingId: mt.meetingId }),
    (e) => e.code === 'GOVERNANCE_MEETING_INVALID_STATE');
});

test('GV4：不存在的委员会不能建会', async (t) => {
  const { c, members } = await setup(t, 'committee-gv4-');
  assert.throws(() => c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: 'no-such-committee', title: 'X',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  }), (e) => ['GOVERNANCE_COMMITTEE_SCOPE_MISMATCH', 'AUTH_COMMITTEE_MISSING'].includes(e.code));
});

test('GV5：错误规则指纹被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv5-');
  assert.throws(() => c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: seed.committeeId, title: 'X',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion,
    ruleSetFingerprint: 'b'.repeat(64),
  }), (e) => e.code === 'GOVERNANCE_RULE_FINGERPRINT_MISMATCH');
});

// ---- Attendance ----

test('GV6：有效成员签到成功，重复签到被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv6-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.governance.recordAttendance(members[0].ctx, { meetingId, membershipId: members[0].membershipId });
  assert.throws(() => c.governance.recordAttendance(members[0].ctx, {
    meetingId, membershipId: members[0].membershipId,
  }), (e) => e.code === 'GOVERNANCE_ATTENDANCE_DUPLICATE');
});

test('GV7：不能代替别人签到（身份不符）', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv7-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  assert.throws(() => c.governance.recordAttendance(members[0].ctx, {
    meetingId, membershipId: members[1].membershipId,
  }), (e) => e.code === 'GOVERNANCE_ATTENDANCE_IDENTITY_MISMATCH');
});

test('GV8：会议未开启不能签到', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv8-');
  const mt = c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: seed.committeeId, title: '未开启',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  assert.throws(() => c.governance.recordAttendance(members[0].ctx, {
    meetingId: mt.meetingId, membershipId: members[0].membershipId,
  }), (e) => e.code === 'GOVERNANCE_MEETING_INVALID_STATE');
});

// ---- Proposal ----

test('GV9：提案提交与修订保留历史', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv9-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  const pr = c.governance.submitProposal(members[0].ctx, {
    meetingId, title: '第一版', description: 'v1',
  });
  const amended = c.governance.amendProposal(members[0].ctx, {
    proposalId: pr.proposalId, expectedRevision: 1, title: '第二版', description: 'v2',
  });
  assert.equal(amended.revision, 2);
  const p = c.governance.getProposal(members[0].ctx, pr.proposalId);
  assert.equal(p.revision, 2);
  assert.equal(p.title, '第二版');
  // 历史事件都在
  const events = c.__internal.store.readAllEvents()
    .filter((e) => e.eventType.startsWith('Proposal'));
  assert.equal(events.length, 2, '提交与修订各一条事件，不覆盖历史');
});

test('GV10：revision 冲突被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv10-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  assert.throws(() => c.governance.amendProposal(members[0].ctx, {
    proposalId: pr.proposalId, expectedRevision: 99, title: 'T2',
  }), (e) => e.code === 'GOVERNANCE_PROPOSAL_REVISION_CONFLICT');
});

test('GV11：非成员不能提交提案', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-gv11-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  const outsider = await c.authenticator.authenticate({ principalId: 'outsider' });
  c.commands.registerPrincipal(rootCtx, { principalId: 'outsider', kind: 'agent', displayName: 'O' });
  // outsider 没有 governance 授权，门禁先拒（比领域层更早，这是期望的 fail-closed 顺序）
  assert.throws(() => c.governance.submitProposal(outsider, { meetingId, title: 'X' }),
    (e) => ['AUTH_POLICY_DENIED', 'GOVERNANCE_PROPOSAL_NOT_MEMBER'].includes(e.code));
});

test('GV12：表决开启后不能修订或撤回', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv12-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  assert.throws(() => c.governance.amendProposal(members[0].ctx, {
    proposalId: pr.proposalId, title: 'T2',
  }), (e) => e.code === 'GOVERNANCE_PROPOSAL_ALREADY_VOTING');
  assert.throws(() => c.governance.withdrawProposal(members[0].ctx, { proposalId: pr.proposalId }),
    (e) => e.code === 'GOVERNANCE_PROPOSAL_ALREADY_VOTING');
});

test('GV13：已撤回提案不能开启表决', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv13-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  c.governance.withdrawProposal(members[0].ctx, { proposalId: pr.proposalId });
  assert.throws(() => c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId }),
    (e) => e.code === 'GOVERNANCE_PROPOSAL_WITHDRAWN');
});

test('GV14：已延期提案不能开启表决，且不产生 Decision', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv14-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  c.governance.deferProposal(members[0].ctx, { proposalId: pr.proposalId });
  assert.throws(() => c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId }),
    (e) => e.code === 'GOVERNANCE_PROPOSAL_DEFERRED');
  const decisions = c.__internal.store.readSnapshot().decisions;
  assert.equal(decisions.length, 0, '延期不得产生决议');
});

// ---- Vote ----

test('GV15：完整表决流程，确定性计票通过', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv15-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[2].ctx, { voteId: vo.voteId, choice: 'against' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  assert.equal(closed.outcome, 'adopted');
  assert.equal(closed.tally.forCount, 2);
  assert.equal(closed.tally.againstCount, 1);
});

test('GV16：平票不通过', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv16-', { memberCount: 2 });
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'against' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  assert.equal(closed.outcome, 'rejected');
});

test('GV17：不足法定人数为 no_quorum', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv17-', { memberCount: 3 });
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  // 只签到 1 人（4 选民需要 3 人）
  c.governance.recordAttendance(members[0].ctx, { meetingId, membershipId: members[0].membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  assert.equal(closed.outcome, 'no_quorum');
});

test('GV18：重复投票被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv18-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  assert.throws(() => c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'against' }),
    (e) => e.code === 'GOVERNANCE_VOTE_DUPLICATE_BALLOT');
});

test('GV19：未出席者不能投票', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv19-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.governance.recordAttendance(members[0].ctx, { meetingId, membershipId: members[0].membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  assert.throws(() => c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' }),
    (e) => e.code === 'GOVERNANCE_VOTE_NOT_ATTENDING');
});

test('GV20：同一提案不能开启第二次表决', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv20-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  assert.throws(() => c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId }),
    (e) => e.code === 'GOVERNANCE_VOTE_ALREADY_OPEN');
});

test('GV21：已关闭表决不能再投票', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv21-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  assert.throws(() => c.governance.castVote(members[2].ctx, { voteId: vo.voteId, choice: 'for' }),
    (e) => e.code === 'GOVERNANCE_VOTE_CLOSED');
});

// ---- Decision ----

test('GV22：同一提案只能产生一个决议', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv22-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  assert.throws(() => c.governance.closeVote(members[0].ctx, { voteId: vo.voteId }),
    (e) => e.code === 'GOVERNANCE_VOTE_CLOSED');
  const decisions = c.__internal.store.readSnapshot().decisions;
  assert.equal(decisions.length, 1);
});

test('GV23：决议 tally 与 VoteCast 事件一致（可重算）', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv23-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'abstain' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });

  const decision = c.governance.getDecision(members[0].ctx, closed.decisionId);
  const tally = JSON.parse(decision.tally_json);
  const ballots = c.__internal.store.readSnapshot().ballots.filter((b) => b.vote_id === vo.voteId);
  const forCount = ballots.filter((b) => b.choice === 'for').length;
  const againstCount = ballots.filter((b) => b.choice === 'against').length;
  const abstainCount = ballots.filter((b) => b.choice === 'abstain').length;
  assert.equal(tally.forCount, forCount);
  assert.equal(tally.againstCount, againstCount);
  assert.equal(tally.abstainCount, abstainCount);
});

// ---- Decision → Mandate ----

test('GV24：adopted 决议可签发 Mandate 并记录 basisDecisionId', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-gv24-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const intent = makeIntent(members);
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T', mandateIntent: intent });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });

  const issued = c.commands.issueMandate(rootCtx, {
    ...intent, committeeId: seed.committeeId, basisDecisionId: closed.decisionId,
  });
  assert.equal(issued.payload.basisDecisionId, closed.decisionId);
  const row = c.__internal.store.readSnapshot().mandates
    .find((m) => m.mandate_id === issued.payload.mandateId);
  assert.equal(row.basis_decision_id, closed.decisionId, '投影必须保存 basis_decision_id');
});

test('GV25：rejected 决议不能签发 Mandate', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv25-', { memberCount: 2 });
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const intent = makeIntent(members);
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T', mandateIntent: intent });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'against' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  assert.equal(closed.outcome, 'rejected');
  assert.throws(() => c.governance.assertDecisionBasis(members[0].ctx, {
    decisionId: closed.decisionId, mandateCandidate: { ...intent, committeeId: seed.committeeId },
  }), (e) => e.code === 'GOVERNANCE_DECISION_NOT_ADOPTED');
});

test('GV26：篡改 actions 的 Mandate 被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv26-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const intent = makeIntent(members);
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T', mandateIntent: intent });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });

  assert.throws(() => c.governance.assertDecisionBasis(members[0].ctx, {
    decisionId: closed.decisionId,
    mandateCandidate: {
      ...intent, committeeId: seed.committeeId,
      actions: ['tool.invoke.read', 'tool.invoke.write'],
    },
  }), (e) => e.code === 'GOVERNANCE_PROPOSAL_INTENT_INVALID');
});

test('GV27：同一 Decision 不能签发第二个 Mandate', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-gv27-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const intent = makeIntent(members);
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T', mandateIntent: intent });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });

  c.commands.issueMandate(rootCtx, {
    ...intent, committeeId: seed.committeeId, basisDecisionId: closed.decisionId,
  });
  assert.throws(() => c.commands.issueMandate(rootCtx, {
    ...intent, committeeId: seed.committeeId, basisDecisionId: closed.decisionId,
  }), (e) => e.code === 'AUTH_MANDATE_INVALID_FIELDS');
});

test('GV28：提案没有 mandateIntent 时不能据此签发', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv28-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: '无授权意图' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  assert.throws(() => c.governance.assertDecisionBasis(members[0].ctx, {
    decisionId: closed.decisionId, mandateCandidate: { ...makeIntent(members), committeeId: seed.committeeId },
  }), (e) => e.code === 'GOVERNANCE_PROPOSAL_INTENT_INVALID');
});

// ---- Minutes ----

test('GV29：会议关闭后可起草并批准纪要', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv29-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.governance.closeMeeting(members[0].ctx, { meetingId });
  const min = c.governance.draftMinutes(members[0].ctx, {
    meetingId, content: '本次会议讨论并通过了事项 A。',
  });
  assert.match(min.contentHash, /^[0-9a-f]{64}$/);
  const approved = c.governance.approveMinutes(members[0].ctx, { minutesId: min.minutesId });
  assert.ok(approved.event);
  const row = c.governance.getMinutes(members[0].ctx, min.minutesId);
  assert.equal(row.status, 'approved');
});

test('GV30：会议未关闭不能起草纪要', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv30-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  assert.throws(() => c.governance.draftMinutes(members[0].ctx, { meetingId, content: 'x' }),
    (e) => e.code === 'GOVERNANCE_MINUTES_INVALID_STATE');
});

test('GV31：重复批准被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv31-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.governance.closeMeeting(members[0].ctx, { meetingId });
  const min = c.governance.draftMinutes(members[0].ctx, { meetingId, content: 'x' });
  c.governance.approveMinutes(members[0].ctx, { minutesId: min.minutesId });
  assert.throws(() => c.governance.approveMinutes(members[0].ctx, { minutesId: min.minutesId }),
    (e) => e.code === 'GOVERNANCE_MINUTES_ALREADY_APPROVED');
});

test('GV32：纪要新版本可 supersedes 旧版本', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv32-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.governance.closeMeeting(members[0].ctx, { meetingId });
  const v1 = c.governance.draftMinutes(members[0].ctx, { meetingId, content: 'v1' });
  const v2 = c.governance.draftMinutes(members[0].ctx, {
    meetingId, content: 'v2 更正', supersedesMinutesId: v1.minutesId,
  });
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  const row = c.governance.getMinutes(members[0].ctx, v2.minutesId);
  assert.equal(row.supersedes_minutes_id, v1.minutesId);
});

test('GV33：纪要引用不存在的决议被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gv33-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.governance.closeMeeting(members[0].ctx, { meetingId });
  assert.throws(() => c.governance.draftMinutes(members[0].ctx, {
    meetingId, content: 'x', decisionIds: ['dcs-not-exist'],
  }), (e) => e.code === 'GOVERNANCE_MINUTES_REFERENCE_INVALID');
});

// ---- 授权矩阵 ----

test('GA1：无 ActorContext 被拒绝', async (t) => {
  const { c, seed } = await setup(t, 'committee-ga1-');
  assert.throws(() => c.governance.scheduleMeeting(null, {
    committeeId: seed.committeeId, title: 'X',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  }), (e) => ['AUTH_ACTOR_CONTEXT_REQUIRED', 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED'].includes(e.code));
});

test('GA2：伪造 ActorContext 被拒绝', async (t) => {
  const { c, seed } = await setup(t, 'committee-ga2-');
  const forged = { principalId: 'p1', sessionId: 'x', expiresAtMs: Date.now() + 60000 };
  assert.throws(() => c.governance.scheduleMeeting(forged, {
    committeeId: seed.committeeId, title: 'X',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
});

test('GA3：没有 governance 授权的主体被拒绝', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-ga3-', {
    actions: ['tool.invoke.read'], // 只给工具授权，不给治理授权
  });
  assert.throws(() => c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: seed.committeeId, title: 'X',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('GA4：撤销 Mandate 后不能继续治理操作', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-ga4-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.commands.revokeMandate(rootCtx, { mandateId: members[0].mandateId });
  assert.throws(() => c.governance.closeMeeting(members[0].ctx, { meetingId }),
    (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('GA5：跨委员会对象访问被拒绝', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-ga5-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  // 建第二个委员会，把 p1 加进去但不给治理授权
  const other = c.commands.createCommittee(rootCtx, {
    name: '另一个委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;
  c.commands.grantMembership(rootCtx, { principalId: 'p1', committeeId: other });
  // p1 的治理 Mandate 属于 seed.committeeId，不能读 other 的会议
  assert.throws(() => c.governance.listMeetings(members[0].ctx, { committeeId: other }),
    (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('GA6：查询也必须带 committeeId', async (t) => {
  const { c, members } = await setup(t, 'committee-ga6-');
  assert.throws(() => c.governance.listMeetings(members[0].ctx, {}),
    (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('GA7：不存在的对象给出稳定错误码', async (t) => {
  const { c, members } = await setup(t, 'committee-ga7-');
  assert.throws(() => c.governance.getMeeting(members[0].ctx, 'no-such'),
    (e) => e.code === 'AUTH_POLICY_DENIED');
  assert.throws(() => c.governance.getProposal(members[0].ctx, 'no-such'),
    (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('GA8：职务名称不自动授予治理权', async (t) => {
  const { c, seed, rootCtx } = await setup(t, 'committee-ga8-', { memberCount: 1, actions: ['tool.invoke.read'] });
  // 给 p1 一个 leadership 职务，但不签 governance Mandate
  const roleId = c.commands.defineRole(rootCtx, {
    committeeId: seed.committeeId, name: '会议主席', scope: 'leadership',
  }).payload.roleDefinitionId;
  const membershipId = c.__internal.store.readSnapshot().memberships
    .find((m) => m.principal_id === 'p1').membership_id;
  c.commands.assignRole(rootCtx, { membershipId, roleDefinitionId: roleId });
  const ctx = await c.authenticator.authenticate({ principalId: 'p1' });
  assert.throws(() => c.governance.scheduleMeeting(ctx, {
    committeeId: seed.committeeId, title: 'X',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  }), (e) => e.code === 'AUTH_POLICY_DENIED', '有 leadership 职务不等于有治理权');
});

// ---- 投影与完整性 ----

test('GP1：治理投影与事件重放一致', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gp1-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId, title: 'T' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });

  assert.equal(c.__internal.store.verifyProjectionConsistency().ok, true);
});

test('GP2：重建后治理投影一致', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gp2-');
  const meetingId = scheduleAndOpen(c, seed, members[0]);
  c.governance.recordAttendance(members[0].ctx, { meetingId, membershipId: members[0].membershipId });

  const before = c.__internal.store.readProjection();
  c.__internal.store.rebuildProjection();
  const after = c.__internal.store.readProjection();
  assert.deepEqual(after.meetings, before.meetings);
  assert.deepEqual(after.attendances, before.attendances);
});

test('GP3：完整性检查通过', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-gp3-');
  scheduleAndOpen(c, seed, members[0]);
  assert.equal(c.__internal.store.checkIntegrity().ok, true);
});

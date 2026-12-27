// POC-13：组织模型关系、Chair/Authority、Agenda 冻结、Resolution/Mandate、Minutes、WorkPackage 与完整性测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../../src/governance/policy/candidate-simple-majority-v1.mjs';
import { openDatabase } from '../../src/persistence/database-adapter.mjs';

const ACTIONS = [
  'organization.committee.read', 'organization.membership.read', 'organization.role.read',
  'governance.meeting.create', 'governance.meeting.open', 'governance.meeting.attendance.record',
  'governance.meeting.close', 'governance.meeting.cancel', 'governance.meeting.read',
  'governance.proposal.submit', 'governance.proposal.amend', 'governance.proposal.read',
  'governance.vote.open', 'governance.vote.cast', 'governance.vote.close', 'governance.vote.read',
  'governance.decision.read',
  'governance.agenda.create',
  'governance.agenda.edit',
  'governance.agenda.freeze',
  'governance.agenda.amend',
  'governance.resolution.issue',
  'governance.resolution.supersede',
  'governance.minutes.draft', 'governance.minutes.approve', 'governance.minutes.read',
  'knowledge.work.create', 'knowledge.work.read',
];

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-relations-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function setup(t, { memberCount = 2 } = {}) {
  const dir = tmp(t);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const members = [];
  for (let i = 1; i <= memberCount; i += 1) {
    const id = `p${i}`;
    c.commands.registerPrincipal(root, { principalId: id, kind: 'agent', displayName: `P${i}` });
    const membershipId = c.commands.grantMembership(root, { principalId: id, committeeId: seed.committeeId }).payload.membershipId;
    members.push({ id, membershipId, ctx: await c.authenticator.authenticate({ principalId: id }) });
  }
  const child = c.commands.createCommittee(root, { name: '下级委员会', parentCommitteeId: seed.committeeId });
  const childId = child.payload?.committeeId ?? child.committeeId;
  const issueMandate = (principalId, committeeId, actions = ACTIONS, over = {}) => {
    const m = c.__internal.store.readSnapshot().memberships
      .find((x) => x.principal_id === principalId && x.committee_id === committeeId && x.status === 'active');
    const res = c.commands.issueMandate(root, {
      granteePrincipalId: principalId, committeeId, membershipId: m.membership_id,
      actions, toolIds: [],
      resourceScope: { resourceTypes: ['committee', 'work_package', 'runtime_run', 'runtime_adapter'], resourceIds: [], dataDomains: [], sourceIds: [] },
      constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
      ...over,
    });
    return res.payload.mandateId;
  };
  const grant = (principalId, committeeId) => c.commands.grantMembership(root, { principalId, committeeId }).payload.membershipId;
  issueMandate(seed.rootPrincipal, seed.committeeId, [
    'organization.committee.read', 'organization.membership.read', 'organization.role.read',
    'governance.meeting.read', 'governance.decision.read', 'governance.minutes.read', 'governance.agenda.create','governance.agenda.edit','governance.agenda.freeze','governance.agenda.amend','governance.resolution.issue','governance.resolution.supersede',
    'authorization.mandate.read',
  ]);
  const chairRoleId = c.__internal.store.readSnapshot().roleDefinitions
    .find((r) => r.committee_id === seed.committeeId && r.semantic_key === 'committee.chair').role_definition_id;
  const makeChildActor = async (principalId = 'p-child') => {
    c.commands.registerPrincipal(root, { principalId, kind: 'agent', displayName: principalId.toUpperCase() });
    const membershipId = c.commands.grantMembership(root, { principalId, committeeId: childId }).payload.membershipId;
    issueMandate(principalId, childId);
    return { id: principalId, membershipId, ctx: await c.authenticator.authenticate({ principalId }) };
  };
  return { c, seed, root, members, childId, issueMandate, grant, dir, chairRoleId, makeChildActor };
}

function scheduleAndOpen(c, actor, committeeId, title = '会议') {
  const mt = c.governance.scheduleMeeting(actor.ctx, {
    committeeId, title,
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  return mt.meetingId;
}

// ===========================================================================
// Principal / Membership / Role
// ===========================================================================

test('OM7：多委员会成员、多职务、语义标识唯一与角色不跨委员会', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, childId, chairRoleId } = env;
  const p1 = members[0];
  env.grant('p1', childId);
  const secretaryRole = c.commands.defineRole(root, { committeeId: seed.committeeId, name: '秘书', scope: 'leadership', semanticKey: 'committee.secretary' }).payload;
  const plainRole = c.commands.defineRole(root, { committeeId: seed.committeeId, name: '普通委员', scope: 'member' }).payload;
  assert.equal(c.__internal.store.readSnapshot().roleDefinitions.find((r) => r.role_definition_id === plainRole.roleDefinitionId).semantic_key, null);
  c.commands.assignRole(root, { membershipId: p1.membershipId, roleDefinitionId: chairRoleId, assignedBy: seed.rootPrincipal });
  c.commands.assignRole(root, { membershipId: p1.membershipId, roleDefinitionId: secretaryRole.roleDefinitionId, assignedBy: seed.rootPrincipal });

  const parentOverview = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  const view = parentOverview.members.find((m) => m.principalId === 'p1');
  assert.equal(view.principal.displayName, 'P1');
  assert.equal(view.roleAssignments.filter((a) => a.status === 'active').length, 2, '同一成员在同一委员会可有多个职务');
  assert.equal(parentOverview.chairs.current.some((x) => x.principalId === 'p1'), true);
  assert.equal(parentOverview.roleDefinitions.find((r) => r.roleDefinitionId === chairRoleId).semanticKey, 'committee.chair');
  // 语义标识在同委员会内唯一
  assert.throws(() => c.commands.defineRole(root, { committeeId: seed.committeeId, name: '主任', scope: 'leadership', semanticKey: 'committee.chair' }),
    (e) => e.code === 'ORG_ROLE_SEMANTIC_KEY_DUPLICATE');
  // 另一个委员会可有相同显示名称与语义标识，但互不混淆
  const childChairRole = c.commands.defineRole(root, { committeeId: childId, name: '主席', scope: 'leadership', semanticKey: 'committee.chair' }).payload;
  assert.ok(childChairRole.roleDefinitionId);
  env.grant('p2', childId);
  env.issueMandate('p2', childId, ['organization.committee.read']);
  const childOverview = c.queries.organization.committeeOverview(members[1].ctx, { committeeId: childId });
  assert.equal(childOverview.chairs.current.length, 0);
  const childMember = childOverview.members.find((m) => m.principalId === 'p1');
  assert.equal(childMember.roleAssignments.length, 0, '父委员会职务不自动继承到子委员会');
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
});

test('OM8：主席撤任与重新任命历史保留；成员撤销级联；归档委员会拒绝新成员/职务/会议', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, childId, issueMandate, chairRoleId } = env;
  const p1 = members[0];
  const a1 = c.commands.assignRole(root, { membershipId: p1.membershipId, roleDefinitionId: chairRoleId, assignedBy: seed.rootPrincipal });
  const firstId = a1.payload?.roleAssignmentId ?? a1.roleAssignmentId;
  c.commands.revokeRoleAssignment(root, { roleAssignmentId: firstId });
  const afterRevoke = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.equal(afterRevoke.chairs.current.some((x) => x.principalId === 'p1'), false);
  assert.equal(afterRevoke.chairs.history.find((x) => x.roleAssignmentId === firstId).status, 'revoked');
  assert.equal(afterRevoke.roleAssignments.find((x) => x.roleAssignmentId === firstId).status, 'revoked');
  const a2 = c.commands.assignRole(root, { membershipId: p1.membershipId, roleDefinitionId: chairRoleId, assignedBy: seed.rootPrincipal });
  const secondId = a2.payload?.roleAssignmentId ?? a2.roleAssignmentId;
  assert.notEqual(secondId, firstId);
  const afterReassign = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.equal(afterReassign.chairs.current.filter((x) => x.principalId === 'p1').length, 1);
  assert.equal(afterReassign.chairs.history.filter((x) => x.principalId === 'p1').length, 2);
  // 成员撤销 → 职务级联撤销；历史保留
  c.commands.revokeMembership(root, { membershipId: p1.membershipId });
  const afterMemberRevoke = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.equal(afterMemberRevoke.members.some((m) => m.principalId === 'p1'), false);
  assert.equal(afterMemberRevoke.memberHistory.some((m) => m.principalId === 'p1' && m.status === 'revoked'), true);
  assert.equal(afterMemberRevoke.roleAssignments.find((x) => x.roleAssignmentId === secondId).status, 'revoked');
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
  // 归档委员会：不得接受新成员/职务/新治理活动
  env.grant('p2', childId);
  issueMandate('p2', childId);
  c.commands.defineRole(root, { committeeId: childId, name: '委员', scope: 'member' });
  c.commands.archiveCommittee(root, { committeeId: childId });
  assert.throws(() => c.commands.grantMembership(root, { principalId: 'p1', committeeId: childId }),
    (e) => e.code === 'ORG_COMMITTEE_ARCHIVED');
  assert.throws(() => c.commands.defineRole(root, { committeeId: childId, name: '新职务', scope: 'member' }),
    (e) => e.code === 'ORG_COMMITTEE_ARCHIVED');
  assert.throws(() => c.governance.scheduleMeeting(members[1].ctx, {
    committeeId: childId, title: '归档后会议',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  }), (e) => e.code === 'GOVERNANCE_COMMITTEE_SCOPE_MISMATCH' || e.code === 'AUTH_POLICY_DENIED' || e.code === 'AUTH_COMMITTEE_INACTIVE');
});

test('OM9：Chair ≠ Authority：撤销 Mandate 后主席仍存在但不可操作；普通成员凭 Mandate 可操作', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, childId, issueMandate, chairRoleId } = env;
  const p1 = members[0];
  const p2 = members[1];
  c.commands.assignRole(root, { membershipId: p1.membershipId, roleDefinitionId: chairRoleId, assignedBy: seed.rootPrincipal });
  // 主席无 Mandate → 拒绝
  assert.throws(() => scheduleAndOpen(c, p1, seed.committeeId), (e) => e.code === 'AUTH_POLICY_DENIED');
  // 普通成员持有合法 Mandate → 允许
  issueMandate('p2', seed.committeeId);
  const m2 = scheduleAndOpen(c, p2, seed.committeeId);
  assert.ok(m2);
  // 主席有 Mandate → 允许；撤销 Mandate 后主席身份仍在但操作被拒
  const chairMandate = issueMandate('p1', seed.committeeId);
  assert.ok(scheduleAndOpen(c, p1, seed.committeeId));
  c.commands.revokeMandate(root, { mandateId: chairMandate });
  const overview = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.equal(overview.chairs.current.some((x) => x.principalId === 'p1'), true);
  assert.equal(overview.mandates.find((m) => m.mandateId === chairMandate).status, 'revoked');
  assert.throws(() => scheduleAndOpen(c, p1, seed.committeeId), (e) => e.code === 'AUTH_POLICY_DENIED');
  // 上级主席不能自动操作下级委员会
  assert.throws(() => c.governance.scheduleMeeting(p1.ctx, {
    committeeId: childId, title: '跨级会议',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  }), (e) => e.code === 'AUTH_POLICY_DENIED' || e.code === 'GOVERNANCE_COMMITTEE_SCOPE_MISMATCH');
  // 职务撤销不留下隐式权限
  const assignmentId = overview.chairs.current.find((x) => x.principalId === 'p1').roleAssignmentId;
  c.commands.revokeRoleAssignment(root, { roleAssignmentId: assignmentId });
  assert.throws(() => scheduleAndOpen(c, p1, seed.committeeId), (e) => e.code === 'AUTH_POLICY_DENIED');
});

// ===========================================================================
// Meeting / Agenda
// ===========================================================================

test('OM10：会议开启时冻结并绑定议程；开启后旧议程不可改，补充版本可追溯；历史无议程兼容', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members } = env;
  const p1 = members[0];
  env.issueMandate('p1', seed.committeeId);
  const meetingId = scheduleAndOpen(c, p1, seed.committeeId, '议程冻结会议');
  const agenda = c.governance.createAgenda(p1.ctx, { meetingId });
  const itemA = c.governance.addAgendaItem(p1.ctx, { agendaId: agenda.agendaId, title: 'A' }).agendaItemId;
  c.governance.addAgendaItem(p1.ctx, { agendaId: agenda.agendaId, title: 'B' });
  const opened = c.governance.openMeeting(p1.ctx, { meetingId });
  assert.equal(opened.agendaId, agenda.agendaId);
  assert.match(opened.agendaContentHash, /^[0-9a-f]{64}$/);
  const view1 = c.governance.getAgendaView(p1.ctx, meetingId);
  assert.equal(view1.agendas[0].status, 'frozen');
  assert.equal(view1.agendas[0].contentHash, opened.agendaContentHash);
  const overview = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.equal(overview.meetings.find((m) => m.meetingId === meetingId).agendaId, agenda.agendaId);
  // 开会后旧议程不可静默修改
  assert.throws(() => c.governance.addAgendaItem(p1.ctx, { agendaId: agenda.agendaId, title: 'X' }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT' || e.code === 'GOVERNANCE_MEETING_INVALID_STATE');
  assert.throws(() => c.governance.reorderAgendaItems(p1.ctx, { agendaId: agenda.agendaId, order: [itemA] }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT' || e.code === 'GOVERNANCE_MEETING_INVALID_STATE');
  assert.throws(() => c.governance.freezeAgenda(p1.ctx, { agendaId: agenda.agendaId }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT' || e.code === 'GOVERNANCE_MEETING_INVALID_STATE');
  // 补充议程：新版本可编辑并重新冻结，旧版本保持不变
  const amended = c.governance.amendAgenda(p1.ctx, { meetingId, supersedesAgendaId: agenda.agendaId });
  assert.equal(amended.revision, 2);
  c.governance.addAgendaItem(p1.ctx, { agendaId: amended.agendaId, title: 'C' });
  c.governance.freezeAgenda(p1.ctx, { agendaId: amended.agendaId });
  const view2 = c.governance.getAgendaView(p1.ctx, meetingId);
  assert.equal(view2.agendas.length, 2);
  assert.equal(view2.agendas[0].items.length, 2);
  assert.equal(view2.agendas[0].contentHash, opened.agendaContentHash);
  assert.deepEqual(view2.agendas[1].items.map((i) => i.title), ['A', 'B', 'C']);
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
  // 会议关闭后不能追加补充议程
  c.governance.closeMeeting(p1.ctx, { meetingId });
  assert.throws(() => c.governance.amendAgenda(p1.ctx, { meetingId, supersedesAgendaId: agenda.agendaId }),
    (e) => e.code === 'GOVERNANCE_MEETING_INVALID_STATE');
  // 历史无议程会议
  const legacyId = scheduleAndOpen(c, p1, seed.committeeId, '历史无议程会议');
  const legacyOpen = c.governance.openMeeting(p1.ctx, { meetingId: legacyId });
  assert.equal(legacyOpen.agendaId, null);
  assert.equal(c.governance.getAgendaView(p1.ctx, legacyId).legacyNoAgenda, true);
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
});

test('OM11：AgendaItem 跨会议/跨委员会引用拒绝；重排与类型校验；Proposal 修订保持历史引用', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, childId } = env;
  const p1 = members[0];
  env.issueMandate('p1', seed.committeeId);
  env.grant('p2', childId);
  env.issueMandate('p2', childId);
  const m1 = scheduleAndOpen(c, p1, seed.committeeId, '会议一');
  const m2 = scheduleAndOpen(c, p1, seed.committeeId, '会议二');
  const initialAgenda = c.governance.createAgenda(p1.ctx, { meetingId: m1 });
  c.governance.openMeeting(p1.ctx, { meetingId: m1 });
  c.governance.openMeeting(p1.ctx, { meetingId: m2 });
  const amended = c.governance.amendAgenda(p1.ctx, { meetingId: m1, supersedesAgendaId: initialAgenda.agendaId });
  const agenda1 = { agendaId: amended.agendaId };
  const pr1 = c.governance.submitProposal(p1.ctx, { meetingId: m1, title: '提案一' });
  const pr2 = c.governance.submitProposal(p1.ctx, { meetingId: m2, title: '提案二' });
  assert.throws(() => c.governance.addAgendaItem(p1.ctx, { agendaId: agenda1.agendaId, title: '跨会议', proposalId: pr2.proposalId }),
    (e) => e.code === 'GOVERNANCE_CROSS_COMMITTEE_REFERENCE' || e.code === 'GOVERNANCE_INVALID_INPUT');
  // 子委员会提案不得进入父委员会议程
  const childMeeting = scheduleAndOpen(c, members[1], childId, '子会议');
  c.governance.openMeeting(members[1].ctx, { meetingId: childMeeting });
  const childProposal = c.governance.submitProposal(members[1].ctx, { meetingId: childMeeting, title: '子提案' });
  assert.throws(() => c.governance.addAgendaItem(p1.ctx, { agendaId: agenda1.agendaId, title: '跨委员会', proposalId: childProposal.proposalId }),
    (e) => e.code === 'GOVERNANCE_CROSS_COMMITTEE_REFERENCE' || e.code === 'GOVERNANCE_INVALID_INPUT');
  // 合法关联 + Proposal 修订后议程仍指向同一 proposalId
  const item = c.governance.addAgendaItem(p1.ctx, { agendaId: agenda1.agendaId, title: '本会议提案', proposalId: pr1.proposalId });
  c.governance.amendProposal(p1.ctx, { proposalId: pr1.proposalId, expectedRevision: 1, title: '提案一（修订）', description: '修订说明' });
  const view = c.governance.getAgendaView(p1.ctx, m1);
  assert.equal(view.agendas.find((a) => a.agendaId === agenda1.agendaId).items[0].proposalId, pr1.proposalId);
  // 重排与类型校验
  const item2 = c.governance.addAgendaItem(p1.ctx, { agendaId: agenda1.agendaId, title: '普通项', itemType: 'report' }).agendaItemId;
  assert.throws(() => c.governance.reorderAgendaItems(p1.ctx, { agendaId: agenda1.agendaId, order: [item.agendaItemId] }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT');
  assert.throws(() => c.governance.reorderAgendaItems(p1.ctx, { agendaId: agenda1.agendaId, order: [item.agendaItemId, 'missing'] }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT');
  assert.throws(() => c.governance.addAgendaItem(p1.ctx, { agendaId: agenda1.agendaId, title: '坏类型', itemType: 'unknown' }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT');
  c.governance.reorderAgendaItems(p1.ctx, { agendaId: agenda1.agendaId, order: [item2, item.agendaItemId] });
  assert.deepEqual(c.governance.getAgendaView(p1.ctx, m1).agendas.find((a) => a.agendaId === agenda1.agendaId).items.map((i) => i.title), ['普通项', '本会议提案']);
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
});

// ===========================================================================
// Decision / Resolution / Mandate
// ===========================================================================

function runAdoptedDecision(c, actor, meetingId, title, attendees) {
  c.governance.openMeeting(actor.ctx, { meetingId });
  for (const m of attendees) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(actor.ctx, { meetingId, title });
  const vo = c.governance.openVote(actor.ctx, { proposalId: pr.proposalId });
  for (const m of attendees) c.governance.castVote(m.ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(actor.ctx, { voteId: vo.voteId });
  return { pr, vo, closed };
}

test('OM12：Resolution 只能来自 adopted Decision；唯一签发、Hash、更正版本与不可反向篡改', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, dir } = env;
  const p1 = members[0];
  env.issueMandate('p1', seed.committeeId);
  env.issueMandate('p2', seed.committeeId);
  // rejected
  const mRejected = scheduleAndOpen(c, p1, seed.committeeId, '否决会议');
  c.governance.openMeeting(p1.ctx, { meetingId: mRejected });
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId: mRejected, membershipId: m.membershipId });
  const prR = c.governance.submitProposal(p1.ctx, { meetingId: mRejected, title: '被否决' });
  const voR = c.governance.openVote(p1.ctx, { proposalId: prR.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: voR.voteId, choice: 'against' });
  c.governance.castVote(members[1].ctx, { voteId: voR.voteId, choice: 'against' });
  const closedR = c.governance.closeVote(p1.ctx, { voteId: voR.voteId });
  assert.equal(closedR.outcome, 'rejected');
  assert.throws(() => c.governance.issueResolution(p1.ctx, { decisionId: closedR.decisionId, title: 'T', body: 'B' }),
    (e) => e.code === 'GOVERNANCE_DECISION_NOT_ADOPTED');
  // no_quorum
  const mNq = scheduleAndOpen(c, p1, seed.committeeId, '不足法定人数');
  c.governance.openMeeting(p1.ctx, { meetingId: mNq });
  c.governance.recordAttendance(p1.ctx, { meetingId: mNq, membershipId: p1.membershipId });
  const prNq = c.governance.submitProposal(p1.ctx, { meetingId: mNq, title: '人数不足' });
  const voNq = c.governance.openVote(p1.ctx, { proposalId: prNq.proposalId });
  c.governance.castVote(p1.ctx, { voteId: voNq.voteId, choice: 'for' });
  const closedNq = c.governance.closeVote(p1.ctx, { voteId: voNq.voteId });
  assert.equal(closedNq.outcome, 'no_quorum');
  assert.throws(() => c.governance.issueResolution(p1.ctx, { decisionId: closedNq.decisionId, title: 'T', body: 'B' }),
    (e) => e.code === 'GOVERNANCE_DECISION_NOT_ADOPTED');
  // adopted → resolution
  const mAdopted = scheduleAndOpen(c, p1, seed.committeeId, '通过会议');
  const { pr, closed } = runAdoptedDecision(c, p1, mAdopted, '通过提案', members);
  assert.equal(closed.outcome, 'adopted');
  const before = c.__internal.store.readSnapshot();
  const res1 = c.governance.issueResolution(p1.ctx, { decisionId: closed.decisionId, title: '正式决议', body: '批准' });
  const after = c.__internal.store.readSnapshot();
  assert.equal(after.decisions.find((d) => d.decision_id === closed.decisionId).outcome, before.decisions.find((d) => d.decision_id === closed.decisionId).outcome, 'Resolution 不得反向篡改 Decision');
  assert.equal(after.votes.find((v) => v.vote_id === closed.voteId).outcome, before.votes.find((v) => v.vote_id === closed.voteId).outcome, 'Resolution 不得反向篡改 Vote');
  assert.match(res1.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(c.governance.getResolution(p1.ctx, res1.resolutionId).created_by, 'principal:p1');
  // 同一 Decision 不得重复签发
  assert.throws(() => c.governance.issueResolution(p1.ctx, { decisionId: closed.decisionId, title: '竞争决议', body: '竞争' }),
    (e) => e.code === 'GOVERNANCE_DECISION_ALREADY_USED');
  // 更正版本
  const res2 = c.governance.issueResolution(p1.ctx, { decisionId: closed.decisionId, title: '正式决议（更正）', body: '批准并补充', supersedesResolutionId: res1.resolutionId });
  assert.equal(res2.version, 2);
  assert.equal(c.governance.getResolution(p1.ctx, res1.resolutionId).status, 'superseded');
  assert.equal(c.governance.getResolution(p1.ctx, res2.resolutionId).status, 'issued');
  // 数据库层唯一性：同一 Decision 不能同时存在两份 issued
  const raw = openDatabase(path.join(dir, 'org.db'));
  try {
    const row = raw.get('SELECT * FROM org_projection_resolution WHERE resolution_id = ?', res2.resolutionId);
    assert.throws(() => raw.run(
      `INSERT INTO org_projection_resolution (resolution_id, decision_id, committee_id, meeting_id, proposal_id, title, body, content_hash, version, status, created_at)
       VALUES ('res-dup', ?, ?, ?, ?, 'dup', 'dup', ?, 99, 'issued', ?)`,
      row.decision_id, row.committee_id, row.meeting_id, row.proposal_id, '0'.repeat(64), row.created_at,
    ));
  } finally { raw.close(); }
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
  // 决议溯源链
  const overview = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.equal(overview.resolutions.find((r) => r.resolutionId === res2.resolutionId).decisionId, closed.decisionId);
  assert.equal(overview.resolutions.find((r) => r.resolutionId === res2.resolutionId).proposalId, pr.proposalId);
  assert.equal(overview.decisions.find((d) => d.decisionId === closed.decisionId).resolutionId, res2.resolutionId);
});

test('OM13：Resolution 不自动签发 Mandate；无权限者不能签发；跨委员会 Resolution 依据被拒', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, childId } = env;
  const p1 = members[0];
  env.issueMandate('p1', seed.committeeId);
  env.issueMandate('p2', seed.committeeId);
  const m1 = scheduleAndOpen(c, p1, seed.committeeId, '授权会议');
  const { closed } = runAdoptedDecision(c, p1, m1, '授权提案', members);
  const beforeCount = c.__internal.store.readSnapshot().mandates.length;
  const res = c.governance.issueResolution(p1.ctx, { decisionId: closed.decisionId, title: '决议', body: '正文' });
  assert.equal(c.__internal.store.readSnapshot().mandates.length, beforeCount, 'Decision / Resolution 不自动签发 Mandate');
  // 无授权者不能签发 Mandate
  const now = Date.now();
  assert.throws(() => c.commands.issueMandate(p1.ctx, {
    granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: p1.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString(),
    basisResolutionId: res.resolutionId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED' || e.code === 'AUTH_NO_MANDATE' || e.code === 'AUTH_MANDATE_INVALID_FIELDS');
  // 子委员会决议作为父委员会 Mandate 依据 → 拒绝
  const childActor = await env.makeChildActor();
  const childMeeting = scheduleAndOpen(c, childActor, childId, '子会议');
  const { closed: childClosed } = runAdoptedDecision(c, childActor, childMeeting, '子提案', [childActor]);
  const childRes = c.governance.issueResolution(childActor.ctx, { decisionId: childClosed.decisionId, title: '子决议', body: '子正文' });
  assert.throws(() => c.commands.issueMandate(root, {
    granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: p1.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString(),
    basisResolutionId: childRes.resolutionId,
  }), (e) => e.code === 'AUTH_MANDATE_INVALID_FIELDS');
  // 合法依据链：basisResolutionId → 自动继承 basisDecisionId
  const issued = c.commands.issueMandate(root, {
    granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: p1.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString(),
    basisResolutionId: res.resolutionId,
  });
  assert.equal(issued.payload.basisDecisionId, closed.decisionId);
  assert.equal(c.queries.authorization.listMandates(root, { committeeId: seed.committeeId })
    .find((m) => m.mandateId === issued.payload.mandateId).basisResolutionId, res.resolutionId);
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
});

// ===========================================================================
// Minutes
// ===========================================================================

test('OM14：Minutes 关联 Agenda/AgendaItem/Proposal/Decision/Resolution；Hash、批准不可改、更正新版本', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members } = env;
  const p1 = members[0];
  env.issueMandate('p1', seed.committeeId);
  env.issueMandate('p2', seed.committeeId);
  const meetingId = scheduleAndOpen(c, p1, seed.committeeId, '纪要会议');
  const agenda = c.governance.createAgenda(p1.ctx, { meetingId });
  const item = c.governance.addAgendaItem(p1.ctx, { agendaId: agenda.agendaId, title: '表决项', itemType: 'vote' }).agendaItemId;
  const opened = c.governance.openMeeting(p1.ctx, { meetingId });
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(p1.ctx, { meetingId, title: '提案' });
  const vo = c.governance.openVote(p1.ctx, { proposalId: pr.proposalId });
  for (const m of members) c.governance.castVote(m.ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(p1.ctx, { voteId: vo.voteId });
  const res = c.governance.issueResolution(p1.ctx, { decisionId: closed.decisionId, title: '决议', body: '正文', agendaItemId: item });
  c.governance.closeMeeting(p1.ctx, { meetingId });

  const m1 = c.governance.draftMinutes(p1.ctx, {
    meetingId, content: '会议纪要正文', decisionIds: [closed.decisionId],
    agendaId: opened.agendaId, agendaItemIds: [item], proposalIds: [pr.proposalId], resolutionIds: [res.resolutionId],
  });
  const list1 = c.queries.governance.listMinutes(root, { committeeId: seed.committeeId });
  const mView = list1.find((m) => m.minutesId === m1.minutesId);
  assert.equal(mView.agendaId, opened.agendaId);
  assert.deepEqual(mView.agendaItemIds, [item]);
  assert.deepEqual(mView.proposalIds, [pr.proposalId]);
  assert.deepEqual(mView.resolutionIds, [res.resolutionId]);
  // 从 Resolution 追溯 Minutes
  const overview = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.deepEqual(overview.resolutions.find((r) => r.resolutionId === res.resolutionId).minutesIds, [m1.minutesId]);
  assert.equal(overview.minutes.find((m) => m.minutesId === m1.minutesId).agendaId, opened.agendaId);
  // 不存在 / 跨会议引用被拒
  assert.throws(() => c.governance.draftMinutes(p1.ctx, { meetingId, content: 'x', agendaId: 'missing' }),
    (e) => e.code === 'GOVERNANCE_MINUTES_REFERENCE_INVALID');
  assert.throws(() => c.governance.draftMinutes(p1.ctx, { meetingId, content: 'x', resolutionIds: ['missing'] }),
    (e) => e.code === 'GOVERNANCE_MINUTES_REFERENCE_INVALID');
  // 另一个会议的议程项不得进入本会议纪要
  const otherMeeting = scheduleAndOpen(c, p1, seed.committeeId, '另一会议');
  const otherAgenda = c.governance.createAgenda(p1.ctx, { meetingId: otherMeeting });
  const otherItem = c.governance.addAgendaItem(p1.ctx, { agendaId: otherAgenda.agendaId, title: '别处' }).agendaItemId;
  assert.throws(() => c.governance.draftMinutes(p1.ctx, { meetingId, content: 'x', agendaItemIds: [otherItem] }),
    (e) => e.code === 'GOVERNANCE_MINUTES_REFERENCE_INVALID');
  // 指定议程与议程项不匹配
  assert.throws(() => c.governance.draftMinutes(p1.ctx, { meetingId, content: 'x', agendaId: opened.agendaId, agendaItemIds: [otherItem] }),
    (e) => e.code === 'GOVERNANCE_MINUTES_REFERENCE_INVALID');
  // 批准后不可再批；更正产生新版本并保留旧版本
  c.governance.approveMinutes(p1.ctx, { minutesId: m1.minutesId });
  assert.throws(() => c.governance.approveMinutes(p1.ctx, { minutesId: m1.minutesId }),
    (e) => e.code === 'GOVERNANCE_MINUTES_ALREADY_APPROVED');
  const m2 = c.governance.draftMinutes(p1.ctx, {
    meetingId, content: '会议纪要正文（更正）', decisionIds: [closed.decisionId],
    agendaId: opened.agendaId, agendaItemIds: [item], proposalIds: [pr.proposalId], resolutionIds: [res.resolutionId],
    supersedesMinutesId: m1.minutesId,
  });
  assert.equal(m2.version, 2);
  c.governance.approveMinutes(p1.ctx, { minutesId: m2.minutesId });
  const all = c.queries.governance.listMinutes(root, { committeeId: seed.committeeId });
  assert.equal(all.length, 2);
  assert.equal(all.find((m) => m.minutesId === m1.minutesId).status, 'approved');
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
});

// ===========================================================================
// WorkPackage / Integrity / Rebuild
// ===========================================================================

test('OM15：WorkPackage 组织引用跨委员会拒绝、失效 Mandate 拒绝、历史状态可见', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, childId } = env;
  const p1 = members[0];
  env.issueMandate('p1', seed.committeeId);
  env.issueMandate('p2', seed.committeeId);
  const childActor = await env.makeChildActor();
  const meetingId = scheduleAndOpen(c, p1, seed.committeeId, '工单会议');
  const { closed } = runAdoptedDecision(c, p1, meetingId, '工单提案', members);
  const res = c.governance.issueResolution(p1.ctx, { decisionId: closed.decisionId, title: '工单决议', body: '正文' });
  const now = Date.now();
  const mandate = c.commands.issueMandate(root, {
    granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: p1.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString(),
    basisResolutionId: res.resolutionId,
  });
  const work = c.workPackages.create(p1.ctx, {
    committeeId: seed.committeeId, projectId: 'proj-1', title: '执行决议', allowedSourceIds: [],
    resolutionId: res.resolutionId, mandateId: mandate.payload.mandateId,
  });
  assert.equal(work.resolutionId, res.resolutionId);
  // 子委员会决议/工单不得跨委员会引用
  const childMeeting = scheduleAndOpen(c, childActor, childId, '子会议');
  const { closed: childClosed } = runAdoptedDecision(c, childActor, childMeeting, '子提案', [childActor]);
  const childRes = c.governance.issueResolution(childActor.ctx, { decisionId: childClosed.decisionId, title: '子决议', body: '子正文' });
  assert.throws(() => c.workPackages.create(p1.ctx, {
    committeeId: seed.committeeId, projectId: 'proj-1', title: '跨委员会', allowedSourceIds: [],
    resolutionId: childRes.resolutionId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
  // Mandate 撤销后不能作为新 WorkPackage 当前授权；历史引用仍可见状态
  c.commands.revokeMandate(root, { mandateId: mandate.payload.mandateId });
  assert.throws(() => c.workPackages.create(p1.ctx, {
    committeeId: seed.committeeId, projectId: 'proj-1', title: '失效授权', allowedSourceIds: [],
    mandateId: mandate.payload.mandateId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
  const overview = c.queries.organization.committeeOverview(root, { committeeId: seed.committeeId });
  assert.equal(overview.workPackages.find((w) => w.workId === work.workId).mandateStatus, 'revoked');
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);
});

test('OM16：投影重建一致；篡改检测；范围外异常不泄露', async (t) => {
  const env = await setup(t);
  const { c, seed, root, members, childId, dir } = env;
  const p1 = members[0];
  env.issueMandate('p1', seed.committeeId);
  env.issueMandate('p2', seed.committeeId);
  const childActor = await env.makeChildActor();
  const meetingId = scheduleAndOpen(c, p1, seed.committeeId, '完整性会议');
  const agenda = c.governance.createAgenda(p1.ctx, { meetingId });
  const item = c.governance.addAgendaItem(p1.ctx, { agendaId: agenda.agendaId, title: '表决项', itemType: 'vote' }).agendaItemId;
  const opened = c.governance.openMeeting(p1.ctx, { meetingId });
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const pr = c.governance.submitProposal(p1.ctx, { meetingId, title: '提案' });
  const vo = c.governance.openVote(p1.ctx, { proposalId: pr.proposalId });
  for (const m of members) c.governance.castVote(m.ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(p1.ctx, { voteId: vo.voteId });
  const res = c.governance.issueResolution(p1.ctx, { decisionId: closed.decisionId, title: '决议', body: '正文', agendaItemId: item });
  c.governance.closeMeeting(p1.ctx, { meetingId });
  const minutes = c.governance.draftMinutes(p1.ctx, {
    meetingId, content: '纪要正文', decisionIds: [closed.decisionId],
    agendaId: opened.agendaId, agendaItemIds: [item], proposalIds: [pr.proposalId], resolutionIds: [res.resolutionId],
  });
  const beforeView = c.governance.getAgendaView(p1.ctx, meetingId);
  const beforeRes = c.governance.getResolution(p1.ctx, res.resolutionId);
  c.__internal.store.rebuildProjection();
  assert.deepEqual(c.governance.getAgendaView(p1.ctx, meetingId), beforeView);
  assert.deepEqual(c.governance.getResolution(p1.ctx, res.resolutionId), beforeRes);
  assert.equal(c.organizationModel.integrity(root, { committeeId: seed.committeeId }).ok, true);

  // 篡改投影 → 完整性检查发现
  const raw = openDatabase(path.join(dir, 'org.db'));
  try {
    raw.run("UPDATE org_projection_agenda SET content_hash = 'tampered' WHERE agenda_id = ?", agenda.agendaId);
    raw.run("UPDATE org_projection_resolution SET body = '篡改正文' WHERE resolution_id = ?", res.resolutionId);
    raw.run("UPDATE org_projection_minutes SET resolution_ids_json = ? WHERE minutes_id = ?", JSON.stringify(['missing-res']), minutes.minutesId);
  } finally { raw.close(); }
  const tampered = c.organizationModel.integrity(root, { committeeId: seed.committeeId });
  const types = new Set(tampered.problems.map((p) => p.type));
  assert.equal(tampered.ok, false);
  assert.equal(types.has('AGENDA_CONTENT_HASH_MISMATCH'), true);
  assert.equal(types.has('RESOLUTION_CONTENT_HASH_MISMATCH'), true);
  assert.equal(types.has('MINUTES_RESOLUTION_MISMATCH'), true);
  // 范围外异常不泄露：子委员会单独检查不包含父委员会的问题
  const childScoped = c.organizationModel.integrity(childActor.ctx, { committeeId: childId });
  assert.equal(childScoped.problems.some((p) => p.committeeId && p.committeeId !== childId), false);
  assert.equal(JSON.stringify(childScoped).includes(seed.committeeId), false);
});

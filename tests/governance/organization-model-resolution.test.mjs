// POC-13：Resolution 实体化、Decision→Resolution→Mandate 依据链、WorkPackage 组织引用与完整性审计。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../../src/governance/policy/candidate-simple-majority-v1.mjs';

const ACTIONS = [
  'organization.committee.read',
  'governance.meeting.create', 'governance.meeting.open', 'governance.meeting.attendance.record',
  'governance.meeting.close', 'governance.meeting.read',
  'governance.proposal.submit', 'governance.proposal.read',
  'governance.vote.open', 'governance.vote.cast', 'governance.vote.close', 'governance.vote.read',
  'governance.decision.read',
  'governance.agenda.create',
  'governance.agenda.edit',
  'governance.agenda.freeze',
  'governance.agenda.amend',
  'governance.resolution.issue',
  'governance.resolution.supersede',
  'knowledge.work.create', 'knowledge.work.read',
];

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-resolution-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function setup(t) {
  const dir = tmp(t);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const members = [];
  for (const id of ['p1', 'p2']) {
    c.commands.registerPrincipal(root, { principalId: id, kind: 'agent', displayName: id.toUpperCase() });
    const membershipId = c.commands.grantMembership(root, { principalId: id, committeeId: seed.committeeId }).payload.membershipId;
    c.commands.issueMandate(root, {
      granteePrincipalId: id, committeeId: seed.committeeId, membershipId,
      actions: ACTIONS, toolIds: [],
      resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: [] },
      constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    });
    members.push({ id, membershipId, ctx: await c.authenticator.authenticate({ principalId: id }) });
  }
  return { c, seed, root, members };
}

test('OM6：Decision→Resolution→Mandate 依据链与 WorkPackage 组织引用', async (t) => {
  const { c, seed, root, members } = await setup(t);
  const [p1, p2] = members;
  const meeting = c.governance.scheduleMeeting(p1.ctx, {
    committeeId: seed.committeeId, title: '决议会议',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  const meetingId = meeting.meetingId;
  const agenda = c.governance.createAgenda(p1.ctx, { meetingId });
  const item = c.governance.addAgendaItem(p1.ctx, { agendaId: agenda.agendaId, title: '表决事项', itemType: 'vote' });
  c.governance.freezeAgenda(p1.ctx, { agendaId: agenda.agendaId });
  c.governance.openMeeting(p1.ctx, { meetingId });
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const proposal = c.governance.submitProposal(p1.ctx, { meetingId, title: '正式提案', proposalType: 'general' });
  const vote = c.governance.openVote(p1.ctx, { proposalId: proposal.proposalId });
  c.governance.castVote(p1.ctx, { voteId: vote.voteId, choice: 'for' });
  c.governance.castVote(p2.ctx, { voteId: vote.voteId, choice: 'for' });
  const closed = c.governance.closeVote(p1.ctx, { voteId: vote.voteId });
  assert.equal(closed.outcome, 'adopted');

  // Resolution 实体化
  const res1 = c.governance.issueResolution(p1.ctx, {
    decisionId: closed.decisionId, title: '正式决议', body: '批准授权', agendaItemId: item.agendaItemId,
  });
  assert.equal(res1.version, 1);
  assert.match(res1.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(c.governance.getResolution(p1.ctx, res1.resolutionId).status, 'issued');
  assert.throws(() => c.governance.issueResolution(p1.ctx, {
    decisionId: closed.decisionId, title: '重复', body: '重复',
  }), (e) => e.code === 'GOVERNANCE_DECISION_ALREADY_USED');

  // 更正版本：旧版本 superseded，新版本 version+1
  const res2 = c.governance.issueResolution(p1.ctx, {
    decisionId: closed.decisionId, title: '正式决议（更正）', body: '批准授权并补充范围',
    supersedesResolutionId: res1.resolutionId,
  });
  assert.equal(res2.version, 2);
  assert.equal(c.governance.getResolution(p1.ctx, res1.resolutionId).status, 'superseded');
  assert.equal(c.governance.getResolution(p1.ctx, res2.resolutionId).status, 'issued');
  assert.equal(c.governance.listResolutions(p1.ctx, { committeeId: seed.committeeId, meetingId }).length, 2);

  // 用 Resolution 作为 Mandate 依据：自动继承 basisDecisionId，且重复使用同一 Decision 被拒
  const issued = c.commands.issueMandate(root, {
    granteePrincipalId: p1.id, committeeId: seed.committeeId, membershipId: p1.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(),
    basisResolutionId: res2.resolutionId,
  });
  assert.equal(issued.payload.basisDecisionId, closed.decisionId);
  assert.equal(issued.payload.basisResolutionId, res2.resolutionId);
  const mandateRow = c.__internal.store.readSnapshot().mandates.find((m) => m.mandate_id === issued.payload.mandateId);
  assert.equal(mandateRow.basis_decision_id, closed.decisionId);
  assert.equal(mandateRow.basis_resolution_id, res2.resolutionId);
  assert.throws(() => c.commands.issueMandate(root, {
    granteePrincipalId: p1.id, committeeId: seed.committeeId, membershipId: p1.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(),
    basisResolutionId: res2.resolutionId,
  }), (e) => e.code === 'AUTH_MANDATE_INVALID_FIELDS');

  // WorkPackage 显式组织引用
  const work = c.workPackages.create(p1.ctx, {
    committeeId: seed.committeeId, projectId: 'proj-1', title: '执行决议',
    allowedSourceIds: [], resolutionId: res2.resolutionId,
    agendaItemId: item.agendaItemId, mandateId: issued.payload.mandateId,
  });
  assert.equal(work.resolutionId, res2.resolutionId);
  assert.equal(work.agendaItemId, item.agendaItemId);
  assert.equal(work.mandateId, issued.payload.mandateId);
  assert.throws(() => c.workPackages.create(p1.ctx, {
    committeeId: seed.committeeId, projectId: 'proj-1', title: '坏引用', allowedSourceIds: [], resolutionId: 'missing',
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
  assert.throws(() => c.workPackages.create(p1.ctx, {
    committeeId: seed.committeeId, projectId: 'proj-1', title: '坏引用2', allowedSourceIds: [], agendaItemId: 'missing',
  }), (e) => e.code === 'AUTH_POLICY_DENIED');

  // Overview 汇总关系
  const overview = c.queries.organization.committeeOverview(p1.ctx, { committeeId: seed.committeeId });
  assert.equal(overview.resolutions.length, 2);
  assert.equal(overview.agendas[0].items[0].agendaItemId, item.agendaItemId);
  assert.equal(overview.workPackages.length, 1);
  assert.equal(overview.workPackages[0].resolutionId, res2.resolutionId);
  assert.equal(overview.relationshipSummary.resolutionCount, 2);

  // 完整性审计通过；撤销 Resolution 后状态为 superseded 且不再可用于新 Mandate
  const integrity = c.organizationModel.integrity(p1.ctx, { committeeId: seed.committeeId });
  assert.equal(integrity.ok, true, JSON.stringify(integrity.problems));
  c.governance.supersedeResolution(p1.ctx, { resolutionId: res2.resolutionId, reason: '撤回' });
  assert.equal(c.governance.getResolution(p1.ctx, res2.resolutionId).status, 'superseded');
  assert.throws(() => c.commands.issueMandate(root, {
    granteePrincipalId: p2.id, committeeId: seed.committeeId, membershipId: p2.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(),
    basisResolutionId: res2.resolutionId,
  }), (e) => e.code === 'AUTH_MANDATE_INVALID_FIELDS');
});

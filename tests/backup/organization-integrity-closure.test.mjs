// POC-13.1：统一组织完整性审计（范围、Hash、WorkPackage、依赖失败）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { runIntegrityAudit } from '../../src/backup/integrity-auditor.mjs';
import { openWorkStore } from '../../src/knowledge/work/work-store.mjs';
import { openDatabase } from '../../src/persistence/database-adapter.mjs';
import { auditOrganizationRelations } from '../../src/governance/organization-integrity.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../../src/governance/policy/candidate-simple-majority-v1.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-integrity-'));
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
  const actions = [
    'organization.committee.read',
    'governance.meeting.create', 'governance.meeting.open', 'governance.meeting.attendance.record',
    'governance.meeting.close', 'governance.meeting.read',
    'governance.proposal.submit', 'governance.proposal.read',
    'governance.vote.open', 'governance.vote.cast', 'governance.vote.close', 'governance.vote.read',
    'governance.decision.read', 'governance.minutes.draft', 'governance.minutes.approve', 'governance.minutes.read',
    'governance.agenda.create', 'governance.agenda.edit', 'governance.agenda.freeze', 'governance.agenda.amend',
    'governance.resolution.issue', 'governance.resolution.supersede',
    'knowledge.work.create', 'knowledge.work.read', 'authorization.mandate.read',
  ];
  const members = [];
  for (const id of ['p1', 'p2']) {
    c.commands.registerPrincipal(root, { principalId: id, kind: 'agent', displayName: id });
    const membershipId = c.commands.grantMembership(root, { principalId: id, committeeId: seed.committeeId }).payload.membershipId;
    c.commands.issueMandate(root, {
      granteePrincipalId: id, committeeId: seed.committeeId, membershipId, actions, toolIds: [],
      resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: [] },
      constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    });
    members.push({ id, membershipId, ctx: await c.authenticator.authenticate({ principalId: id }) });
  }
  const rootMembership = c.__internal.store.readSnapshot().memberships
    .find((m) => m.principal_id === seed.rootPrincipal && m.status === 'active');
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: rootMembership.membership_id,
    actions: ['organization.committee.read', 'governance.meeting.read', 'governance.decision.read', 'governance.minutes.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const meeting = c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: seed.committeeId, title: '完整性会议',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  const meetingId = meeting.meetingId;
  const agenda = c.governance.createAgenda(members[0].ctx, { meetingId });
  const item = c.governance.addAgendaItem(members[0].ctx, { agendaId: agenda.agendaId, title: '表决项', itemType: 'vote' }).agendaItemId;
  c.governance.freezeAgenda(members[0].ctx, { agendaId: agenda.agendaId });
  c.governance.openMeeting(members[0].ctx, { meetingId });
  for (const m of members) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const proposal = c.governance.submitProposal(members[0].ctx, { meetingId, title: '完整性提案' });
  const vote = c.governance.openVote(members[0].ctx, { proposalId: proposal.proposalId });
  for (const m of members) c.governance.castVote(m.ctx, { voteId: vote.voteId, choice: 'for' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vote.voteId });
  const resolution = c.governance.issueResolution(members[0].ctx, { decisionId: closed.decisionId, title: '完整性决议', body: '正文', agendaItemId: item });
  c.governance.closeMeeting(members[0].ctx, { meetingId });
  const minutes = c.governance.draftMinutes(members[0].ctx, {
    meetingId, content: '完整性纪要', decisionIds: [closed.decisionId],
    agendaId: agenda.agendaId, agendaItemIds: [item], proposalIds: [proposal.proposalId], resolutionIds: [resolution.resolutionId],
  });
  c.governance.approveMinutes(members[0].ctx, { minutesId: minutes.minutesId });
  const work = c.workPackages.create(members[0].ctx, {
    committeeId: seed.committeeId, projectId: 'p1', title: '完整性工作包', allowedSourceIds: [],
    resolutionId: resolution.resolutionId, agendaItemId: item,
  });
  return { c, dir, seed, root, members, meetingId, agenda, item, closed, resolution, minutes, work };
}

test('OIC1：范围审计发现议程 committee_id 被改为范围外，且与全局审计结论一致', async (t) => {
  const env = await setup(t);
  const db = openDatabase(path.join(env.dir, 'org.db'));
  try { db.run("UPDATE org_projection_agenda SET committee_id = 'cmt-other' WHERE agenda_id = ?", env.agenda.agendaId); } finally { db.close(); }
  const scoped = env.c.organizationModel.integrity(env.root, { committeeId: env.seed.committeeId });
  assert.equal(scoped.ok, false, JSON.stringify(scoped.problems));
  assert.ok(scoped.problems.some((p) => p.type === 'AGENDA_COMMITTEE_MISMATCH'), JSON.stringify(scoped.problems));
  const full = env.c.queries.integrityAudit();
  assert.equal(full.ok, false);
  assert.ok(full.findings.some((f) => f.code === 'GOVERNANCE_AGENDA_COMMITTEE_MISMATCH'));
  // 范围审计不包含全局其他委员会内部细节
  assert.equal(JSON.stringify(scoped.problems).includes('cmt-other'), false);
});

test('OIC2：Resolution / Minutes 内容被篡改时两种审计都失败', async (t) => {
  const env = await setup(t);
  const db = openDatabase(path.join(env.dir, 'org.db'));
  try {
    db.run("UPDATE org_projection_resolution SET body = '篡改正文' WHERE resolution_id = ?", env.resolution.resolutionId);
    db.run("UPDATE org_projection_minutes SET resolution_ids_json = ? WHERE minutes_id = ?", JSON.stringify(['res-missing']), env.minutes.minutesId);
  } finally { db.close(); }
  const scoped = env.c.organizationModel.integrity(env.root, { committeeId: env.seed.committeeId });
  assert.equal(scoped.ok, false);
  assert.ok(scoped.problems.some((p) => p.type === 'RESOLUTION_CONTENT_HASH_MISMATCH'));
  assert.ok(scoped.problems.some((p) => p.type === 'MINUTES_RESOLUTION_MISMATCH'));
  const full = env.c.queries.integrityAudit();
  assert.equal(full.ok, false);
  assert.ok(full.findings.some((f) => f.code === 'GOVERNANCE_RESOLUTION_CONTENT_HASH_MISMATCH'));
  assert.ok(full.findings.some((f) => f.code === 'GOVERNANCE_MINUTES_RESOLUTION_MISMATCH'));
});

test('OIC3：WorkPackage 组织引用断裂时两种审计都失败', async (t) => {
  const env = await setup(t);
  const db = env.c.__internal.workStore.__rawDatabaseForTests;
  db.run("UPDATE work_package SET resolution_id = 'res-missing' WHERE work_id = ?", env.work.workId);
  const scoped = env.c.organizationModel.integrity(env.root, { committeeId: env.seed.committeeId });
  assert.equal(scoped.ok, false);
  assert.ok(scoped.problems.some((p) => p.type === 'WORKPACKAGE_RESOLUTION_MISSING'), JSON.stringify(scoped.problems));
  const full = env.c.queries.integrityAudit();
  assert.equal(full.ok, false);
  assert.ok(full.findings.some((f) => f.code === 'WORKPACKAGE_RESOLUTION_MISSING'));
});

test('OIC4：Work Store 读取失败时审计 fail-closed，不返回 ok=true', () => {
  const broken = { listWorks() { throw new Error('boom'); } };
  const result = runIntegrityAudit({
    store: { readSnapshot: () => ({ committees: [], mandates: [], memberships: [], principals: [] }) },
    workStore: broken,
  });
  assert.equal(result.ok, false);
  assert.ok(result.findings.some((f) => f.code === 'WORK_AUDIT_DEPENDENCY_UNAVAILABLE'));
});

test('OIC5：已完成 WorkPackage 的 Review 授权失效可被完整性审计检出', (t) => {
  const dir = tmp(t);
  const workStore = openWorkStore({ file: path.join(dir, 'work.db') });
  t.after(() => { try { workStore.close(); } catch {} });
  workStore.insertWork({
    workId: 'w1', projectId: 'p1', committeeId: 'c1', title: 't', objective: 'o', status: 'completed',
    createdBy: 'principal:agent-1', allowedSourceIds: [], contextManifestId: null, acceptanceCriteria: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  workStore.insertReview({
    reviewId: 'rev1', workId: 'w1', reviewerPrincipalId: 'reviewer-1', committeeId: 'c1', membershipId: 'm1',
    criteriaSnapshotHash: 'c', evidenceSnapshotHash: 'e', decision: 'approved', comment: '',
    authorizationDecisionRef: 'a', snapshot: { workId: 'w1' }, createdAt: new Date().toISOString(),
  });
  const snapshot = {
    committees: [{ committee_id: 'c1', status: 'active' }],
    principals: [{ principal_id: 'reviewer-1' }],
    memberships: [{ membership_id: 'm1', principal_id: 'reviewer-1', committee_id: 'c1', status: 'active' }],
    mandates: [],
    meetings: [], agendas: [], agendaItems: [], proposals: [], votes: [], decisions: [], resolutions: [], minutes: [],
  };
  const findings = auditOrganizationRelations({ snapshot, workStore, committeeId: 'c1' });
  assert.ok(findings.some((f) => f.code === 'WORKPACKAGE_REVIEW_MANDATE_INVALID'), JSON.stringify(findings));
});

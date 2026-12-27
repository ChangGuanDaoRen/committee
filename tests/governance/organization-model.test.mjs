// POC-13：组织模型实体化（Role 语义、Chair≠Authority、层级不继承、Agenda、Resolution、Mandate、Minutes、Overview）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createTestGovernanceRuleRegistry } from '../../src/governance/policy/governance-rule-registry.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-model-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function setup(t) {
  const dir = tmp(t);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const ruleRegistry = createTestGovernanceRuleRegistry();
  const now = Date.now();
  c.commands.registerPrincipal(root, { principalId: 'agent-chair', kind: 'agent', displayName: 'Chair Agent' });
  c.commands.registerPrincipal(root, { principalId: 'agent-member', kind: 'agent', displayName: 'Member Agent' });
  c.commands.registerPrincipal(root, { principalId: 'agent-reviewer', kind: 'agent', displayName: 'Reviewer Agent' });
  c.commands.registerPrincipal(root, { principalId: 'child-viewer', kind: 'agent', displayName: 'Child Viewer' });
  const parentMembership = c.commands.grantMembership(root, { principalId: 'agent-chair', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.grantMembership(root, { principalId: 'agent-member', committeeId: seed.committeeId });
  c.commands.grantMembership(root, { principalId: 'agent-reviewer', committeeId: seed.committeeId });
  const existingChairRole = c.__internal.store.readSnapshot().roleDefinitions
    .find((r) => r.committee_id === seed.committeeId && r.semantic_key === 'committee.chair');
  const parentChairRole = existingChairRole?.role_definition_id
    ?? c.commands.defineRole(root, { committeeId: seed.committeeId, name: '主席', scope: 'leadership', semanticKey: 'committee.chair' }).payload?.roleDefinitionId;
  const chairAssignment = c.commands.assignRole(root, { membershipId: parentMembership, roleDefinitionId: parentChairRole, assignedBy: seed.rootPrincipal });
  const child = c.commands.createCommittee(root, { name: '下级委员会', parentCommitteeId: seed.committeeId });
  const childId = child.payload?.committeeId ?? child.committeeId;
  c.commands.grantMembership(root, { principalId: 'child-viewer', committeeId: childId });
  const rules = ruleRegistry.list()[0];
  const ruleSet = rules ?? { ruleSetId: 'candidate-simple-majority-v1', ruleSetVersion: 1, ruleSetFingerprint: 'test-fingerprint' };
  const mandate = (principalId, committeeId = seed.committeeId, actions = ['organization.committee.read', 'governance.meeting.read', 'governance.proposal.read', 'governance.vote.read', 'governance.decision.read', 'governance.minutes.read', 'governance.agenda.create','governance.agenda.edit','governance.agenda.freeze','governance.agenda.amend','governance.resolution.issue','governance.resolution.supersede', 'knowledge.work.create']) => {
    const m = c.__internal.store.readSnapshot().memberships.find((x) => x.principal_id === principalId && x.committee_id === committeeId && x.status === 'active');
    c.commands.issueMandate(root, {
      granteePrincipalId: principalId, committeeId, membershipId: m.membership_id,
      actions, toolIds: [],
      resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: [] },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    });
  };
  // Root 需要读取授权才能调用 committeeOverview（seed 仅含组织管理写动作）
  mandate('test-root', seed.committeeId, ['organization.committee.read', 'organization.membership.read', 'organization.role.read']);
  mandate('child-viewer', childId, ['organization.committee.read']);
  const childViewer = await c.authenticator.authenticate({ principalId: 'child-viewer' });
  const chair = await c.authenticator.authenticate({ principalId: 'agent-chair' });
  const member = await c.authenticator.authenticate({ principalId: 'agent-member' });
  const reviewer = await c.authenticator.authenticate({ principalId: 'agent-reviewer' });
  return { c, dir, root, seed, chair, member, reviewer, childViewer, childId, chairAssignment, ruleRegistry, ruleSet, mandate, ruleRegistryObject: ruleRegistry };
}

test('OM1：Chair 是 RoleAssignment 语义身份；无 Mandate 不得执行治理写操作', async (t) => {
  const env = await setup(t);
  const overview = env.c.queries.organization.committeeOverview(env.root, { committeeId: env.seed.committeeId });
  assert.equal(overview.chairs.current.some((c) => c.principalId === 'agent-chair'), true);
  assert.equal(overview.roleDefinitions.find((r) => r.semanticKey === 'committee.chair')?.name, '主席');
  // Chair 无任何 Mandate → 会议读取与治理写操作均拒绝
  assert.throws(() => env.c.governance.listMeetings(env.chair, { committeeId: env.seed.committeeId }),
    (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('OM2：普通成员持有合法 Mandate 可执行授权范围内动作；上级主席不自动拥有下级权限', async (t) => {
  const env = await setup(t);
  env.mandate('agent-member');
  env.mandate('agent-chair');
  assert.equal(Array.isArray(env.c.governance.listMeetings(env.member, { committeeId: env.seed.committeeId })), true);
  // 上级主席未加入下级委员会，也无下级 Mandate
  assert.throws(() => env.c.governance.listMeetings(env.chair, { committeeId: env.childId }),
    (e) => e.code === 'AUTH_POLICY_DENIED' || e.code === 'GOVERNANCE_COMMITTEE_SCOPE_MISMATCH');
  const overview = env.c.queries.organization.committeeOverview(env.root, { committeeId: env.seed.committeeId });
  assert.ok(overview.hierarchy.childIds.includes(env.childId));
  const childOverview = env.c.queries.organization.committeeOverview(env.childViewer, { committeeId: env.childId });
  assert.equal(childOverview.chairs.current.length, 0);
  assert.equal(childOverview.hierarchy.parentIds.includes(env.seed.committeeId), true);
});

test('OM3：Member 视图 = Principal + Membership + RoleAssignment；撤任与重新任命保留历史', async (t) => {
  const env = await setup(t);
  const before = env.c.queries.organization.committeeOverview(env.root, { committeeId: env.seed.committeeId });
  const chairMember = before.members.find((m) => m.principalId === 'agent-chair');
  assert.equal(chairMember.principal.displayName, 'Chair Agent');
  assert.equal(chairMember.roleAssignments.some((a) => a.semanticKey === 'committee.chair' && a.status === 'active'), true);
  const assignmentId = before.chairs.current.find((c) => c.principalId === 'agent-chair').roleAssignmentId;
  env.c.commands.revokeRoleAssignment(env.root, { roleAssignmentId: assignmentId });
  const after = env.c.queries.organization.committeeOverview(env.root, { committeeId: env.seed.committeeId });
  assert.equal(after.chairs.current.some((c) => c.principalId === 'agent-chair'), false);
  assert.equal(after.roleAssignments.find((a) => a.roleAssignmentId === assignmentId).status, 'revoked');
  const roleDefId = after.roleDefinitions.find((r) => r.semanticKey === 'committee.chair').roleDefinitionId;
  env.c.commands.assignRole(env.root, { membershipId: chairMember.membershipId, roleDefinitionId: roleDefId, assignedBy: env.seed.rootPrincipal });
  const again = env.c.queries.organization.committeeOverview(env.root, { committeeId: env.seed.committeeId });
  assert.equal(again.chairs.current.filter((c) => c.principalId === 'agent-chair').length, 1);
  assert.notEqual(again.chairs.current.find((c) => c.principalId === 'agent-chair').roleAssignmentId, assignmentId);
  assert.equal(again.roleAssignments.filter((a) => a.roleDefinitionId === roleDefId).length, 3);
});

test('OM4：Agenda / AgendaItem 版本化、冻结、Hash、Proposal 同会议同委员会约束与历史兼容', async (t) => {
  const env = await setup(t);
  env.mandate('agent-member', env.seed.committeeId, ['organization.committee.read', 'governance.meeting.read', 'governance.meeting.create', 'governance.meeting.open', 'governance.proposal.submit', 'governance.proposal.read', 'governance.vote.read', 'governance.decision.read', 'governance.minutes.read', 'governance.agenda.create','governance.agenda.edit','governance.agenda.freeze','governance.agenda.amend','governance.resolution.issue','governance.resolution.supersede']);
  const rs = env.ruleRegistry.list()[0];
  const meeting = env.c.governance.scheduleMeeting(env.member, {
    committeeId: env.seed.committeeId, title: '正式会议',
    ruleSetId: rs.ruleSetId, ruleSetVersion: rs.ruleSetVersion,
    ruleSetFingerprint: rs.fingerprint,
  });
  const meetingId = meeting.meetingId;
  const agenda = env.c.governance.createAgenda(env.member, { meetingId });
  env.c.governance.addAgendaItem(env.member, { agendaId: agenda.agendaId, title: '工作汇报', itemType: 'report' });
  env.c.governance.addAgendaItem(env.member, { agendaId: agenda.agendaId, title: '审议授权', itemType: 'discussion' });
  const frozen = env.c.governance.freezeAgenda(env.member, { agendaId: agenda.agendaId });
  assert.match(frozen.contentHash, /^[0-9a-f]{64}$/);
  const view = env.c.governance.getAgendaView(env.member, meetingId);
  assert.equal(view.agendas[0].status, 'frozen');
  assert.equal(view.agendas[0].items.length, 2);
  assert.equal(view.agendas[0].items[0].itemType, 'report');
  assert.throws(() => env.c.governance.addAgendaItem(env.member, { agendaId: agenda.agendaId, title: '篡改' }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT');
  assert.throws(() => env.c.governance.addAgendaItem(env.member, { agendaId: agenda.agendaId, title: '跨会议', proposalId: 'proposal-other' }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT' || e.code === 'GOVERNANCE_CROSS_COMMITTEE_REFERENCE');
  env.c.governance.openMeeting(env.member, { meetingId });
  const proposal = env.c.governance.submitProposal(env.member, {
    meetingId, title: '授权提案', description: 'test', proposalType: 'general',
  });
  assert.ok(proposal.proposalId);
  // 历史 Meeting 无 Agenda 时 legacyNoAgenda=true
  const legacy = env.c.governance.scheduleMeeting(env.member, {
    committeeId: env.seed.committeeId, title: '历史会议',
    ruleSetId: rs.ruleSetId, ruleSetVersion: rs.ruleSetVersion,
    ruleSetFingerprint: rs.fingerprint,
  });
  assert.equal(env.c.governance.getAgendaView(env.member, legacy.meetingId).legacyNoAgenda, true);
});

test('OM5：Agenda 重排、冻结哈希、补充版本与完整性审计', async (t) => {
  const env = await setup(t);
  env.mandate('agent-member', env.seed.committeeId, [
    'organization.committee.read', 'governance.meeting.read', 'governance.meeting.create', 'governance.agenda.create','governance.agenda.edit','governance.agenda.freeze','governance.agenda.amend','governance.resolution.issue','governance.resolution.supersede',
  ]);
  const rs = env.ruleRegistry.list()[0];
  const meeting = env.c.governance.scheduleMeeting(env.member, {
    committeeId: env.seed.committeeId, title: '议程会议',
    ruleSetId: rs.ruleSetId, ruleSetVersion: rs.ruleSetVersion, ruleSetFingerprint: rs.fingerprint,
  });
  const meetingId = meeting.meetingId;
  const agenda = env.c.governance.createAgenda(env.member, { meetingId });
  const a = env.c.governance.addAgendaItem(env.member, { agendaId: agenda.agendaId, title: 'A' }).agendaItemId;
  const b = env.c.governance.addAgendaItem(env.member, { agendaId: agenda.agendaId, title: 'B' }).agendaItemId;
  const c = env.c.governance.addAgendaItem(env.member, { agendaId: agenda.agendaId, title: 'C' }).agendaItemId;
  env.c.governance.reorderAgendaItems(env.member, { agendaId: agenda.agendaId, order: [c, a, b] });
  const view0 = env.c.governance.getAgendaView(env.member, meetingId);
  assert.deepEqual(view0.agendas[0].items.map((i) => i.title), ['C', 'A', 'B']);
  const frozen = env.c.governance.freezeAgenda(env.member, { agendaId: agenda.agendaId });
  assert.match(frozen.contentHash, /^[0-9a-f]{64}$/);
  { const r = env.c.organizationModel.integrity(env.member, { committeeId: env.seed.committeeId }); assert.equal(r.ok, true, JSON.stringify(r.problems)); }
  // 补充版本：复制已有议题、保留顺序、可继续编辑并重新冻结
  const amended = env.c.governance.amendAgenda(env.member, { meetingId, supersedesAgendaId: agenda.agendaId });
  assert.equal(amended.revision, 2);
  env.c.governance.addAgendaItem(env.member, { agendaId: amended.agendaId, title: 'D' });
  env.c.governance.freezeAgenda(env.member, { agendaId: amended.agendaId });
  const view1 = env.c.governance.getAgendaView(env.member, meetingId);
  assert.equal(view1.agendas.length, 2);
  assert.deepEqual(view1.agendas[1].items.map((i) => i.title), ['C', 'A', 'B', 'D']);
  assert.equal(view1.agendas[0].status, 'frozen');
  assert.equal(view1.agendas[1].status, 'frozen');
  { const r = env.c.organizationModel.integrity(env.member, { committeeId: env.seed.committeeId }); assert.equal(r.ok, true, JSON.stringify(r.problems)); }
});

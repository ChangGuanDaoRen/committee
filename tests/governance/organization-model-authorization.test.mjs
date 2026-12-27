// POC-13.1：Agenda/Resolution 读写动作分离，只持读动作不能写。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../../src/governance/policy/candidate-simple-majority-v1.mjs';
import { createOrganizationModelService } from '../../src/governance/organization-model-service.mjs';

const READ_ACTIONS = ['organization.committee.read', 'governance.meeting.read', 'governance.decision.read'];
const WRITE_ACTIONS = [
  'organization.committee.read',
  'governance.meeting.create', 'governance.meeting.open', 'governance.meeting.attendance.record',
  'governance.meeting.close', 'governance.meeting.read',
  'governance.proposal.submit', 'governance.proposal.read',
  'governance.vote.open', 'governance.vote.cast', 'governance.vote.close', 'governance.vote.read',
  'governance.decision.read',
  'governance.agenda.create', 'governance.agenda.edit', 'governance.agenda.freeze', 'governance.agenda.amend',
  'governance.resolution.issue', 'governance.resolution.supersede',
];
const SCOPE = { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: [] };
const CONSTRAINTS = { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false };

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-auth-'));
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  async function member(id, actions) {
    c.commands.registerPrincipal(root, { principalId: id, kind: 'agent', displayName: id });
    const membershipId = c.commands.grantMembership(root, { principalId: id, committeeId: seed.committeeId }).payload.membershipId;
    c.commands.issueMandate(root, {
      granteePrincipalId: id, committeeId: seed.committeeId, membershipId, actions, toolIds: [],
      resourceScope: SCOPE, constraints: CONSTRAINTS,
      validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    });
    return { id, membershipId, ctx: await c.authenticator.authenticate({ principalId: id }) };
  }
  const p1 = await member('p1', WRITE_ACTIONS);
  const p2 = await member('p2', WRITE_ACTIONS);
  const p3 = await member('p3', WRITE_ACTIONS);
  const reader = await member('reader', READ_ACTIONS);
  const meeting = c.governance.scheduleMeeting(p1.ctx, {
    committeeId: seed.committeeId, title: '授权会议',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  const meetingId = meeting.meetingId;
  const agenda = c.governance.createAgenda(p1.ctx, { meetingId });
  const item = c.governance.addAgendaItem(p1.ctx, { agendaId: agenda.agendaId, title: '事项', itemType: 'vote' });
  c.governance.freezeAgenda(p1.ctx, { agendaId: agenda.agendaId });
  c.governance.openMeeting(p1.ctx, { meetingId });
  for (const m of [p1, p2, p3]) c.governance.recordAttendance(m.ctx, { meetingId, membershipId: m.membershipId });
  const proposal = c.governance.submitProposal(p1.ctx, { meetingId, title: '提案' });
  const vote = c.governance.openVote(p1.ctx, { proposalId: proposal.proposalId });
  for (const m of [p1, p2, p3]) c.governance.castVote(m.ctx, { voteId: vote.voteId, choice: 'for' });
  const decided = c.governance.closeVote(p1.ctx, { voteId: vote.voteId });
  const resolution = c.governance.issueResolution(p1.ctx, { decisionId: decided.decisionId, title: '决议', body: '正文' });
  return { c, seed, reader, meetingId, agenda, item, decisionId: decided.decisionId, resolution };
}

test('OA1：只持 read 动作不能执行 Agenda/Resolution 任一写动作；读动作仍可用', async (t) => {
  const env = await setup(t);
  const { c, reader } = env;
  const denied = (fn) => assert.throws(fn, (e) => e.code === 'AUTH_POLICY_DENIED');
  denied(() => c.governance.createAgenda(reader.ctx, { meetingId: env.meetingId }));
  denied(() => c.governance.addAgendaItem(reader.ctx, { agendaId: env.agenda.agendaId, title: '越权' }));
  denied(() => c.governance.reorderAgendaItems(reader.ctx, { agendaId: env.agenda.agendaId, order: [env.item.agendaItemId] }));
  denied(() => c.governance.freezeAgenda(reader.ctx, { agendaId: env.agenda.agendaId }));
  denied(() => c.governance.amendAgenda(reader.ctx, { meetingId: env.meetingId, supersedesAgendaId: env.agenda.agendaId }));
  denied(() => c.governance.issueResolution(reader.ctx, { decisionId: env.decisionId, title: '越权', body: 'x' }));
  denied(() => c.governance.supersedeResolution(reader.ctx, { resolutionId: env.resolution.resolutionId, reason: '越权' }));

  // 读动作仍允许
  assert.equal(c.governance.getAgendaView(reader.ctx, env.meetingId).meetingId, env.meetingId);
  assert.equal(c.governance.listResolutions(reader.ctx, { committeeId: env.seed.committeeId }).length, 1);
  assert.equal(c.governance.getResolution(reader.ctx, env.resolution.resolutionId).resolution_id, env.resolution.resolutionId);
});

test('OA2：领域服务直接调用也必须拒绝无 ActorContext 的写请求', async (t) => {
  const env = await setup(t);
  const service = createOrganizationModelService({ store: env.c.__internal.store });
  assert.throws(() => service.createAgenda({ meetingId: env.meetingId }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT');
  assert.throws(() => service.supersedeResolution({ resolutionId: env.resolution.resolutionId, reason: 'x' }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT');
});


test('OA3：assertActorContext 失败时拒绝写入且不落事件', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-auth-assert-'));
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const store = c.__internal.store;
  const service = createOrganizationModelService({
    store,
    assertActorContext: (ctx) => {
      if (!ctx || ctx.principalId !== seed.rootPrincipal) throw new Error('AUTH_ACTOR_CONTEXT_FORGED');
    },
  });
  const before = store.readEvents('org').length;
  assert.throws(() => service.createAgenda({ actorContext: { principalId: 'forged' }, meetingId: 'm1' }),
    (e) => e.code === 'GOVERNANCE_INVALID_INPUT');
  assert.equal(store.readEvents('org').length, before, '拒绝写入时不得新增事件');
});

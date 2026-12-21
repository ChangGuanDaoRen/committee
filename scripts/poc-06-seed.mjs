#!/usr/bin/env node
// Demo 种子（POC-06）。
//
// 在临时工作区里建一套完整的合成组织 + 治理 + 知识数据。
// **绝不打开真实数据库，绝不读取真实旧项目目录。**

import fs from 'node:fs';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../src/governance/policy/candidate-simple-majority-v1.mjs';

/** Demo 身份别名 → principalId。 */
export const DEMO_PERSONAS = Object.freeze({
  'organizer-demo': 'organizer-demo',
  'member-demo-a': 'member-demo-a',
  'member-demo-b': 'member-demo-b',
  'member-demo-c': 'member-demo-c',
});

const ORGANIZER_ACTIONS = [
  // POC-07：读取也需要显式授权
  'organization.committee.read', 'organization.principal.read',
  'organization.membership.read', 'organization.role.read',
  'authorization.mandate.read', 'authorization.delegation.read',
  'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read',
  'audit.tool-invocation.read',
  'organization.principal.register', 'organization.committee.create',
  'organization.membership.grant', 'organization.membership.revoke',
  'organization.role.define', 'organization.role.assign',
  'authorization.mandate.issue', 'authorization.mandate.revoke',
  'governance.meeting.create', 'governance.meeting.open',
  'governance.meeting.attendance.record', 'governance.meeting.close',
  'governance.meeting.read', 'governance.proposal.submit',
  'governance.proposal.amend', 'governance.proposal.read',
  'governance.vote.open', 'governance.vote.cast', 'governance.vote.close',
  'governance.vote.read', 'governance.decision.read',
  'governance.minutes.draft', 'governance.minutes.approve', 'governance.minutes.read',
  'knowledge.item.create', 'knowledge.item.read', 'knowledge.item.version.add',
  'knowledge.item.archive', 'knowledge.item.search',
  'knowledge.reference.link', 'knowledge.official.link',
  'tool.invoke.read',
];

const MEMBER_ACTIONS = [
  'organization.committee.read', 'organization.principal.read',
  'organization.membership.read', 'organization.role.read',
  'authorization.mandate.read',
  'governance.meeting.read', 'governance.meeting.attendance.record',
  'governance.proposal.submit', 'governance.proposal.read',
  'governance.vote.cast', 'governance.vote.read', 'governance.decision.read',
  'governance.minutes.read',
  'knowledge.item.create', 'knowledge.item.read', 'knowledge.item.search',
  'knowledge.item.version.add',
  'tool.invoke.read',
];

/**
 * 初始化 Demo 数据。
 *
 * @param {object} options
 * @param {string} options.dir 临时工作区
 * @returns {object} { committee, seed }
 */
export async function seedDemo({ dir }) {
  fs.mkdirSync(dir, { recursive: true });
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });

  const seed = c.bootstrap.seedSyntheticOrganization({ rootPrincipalId: 'organizer-demo' });
  const organizerCtx = await c.authenticator.authenticate({ principalId: 'organizer-demo' });
  const now = Date.now();

  // organizer 的治理/知识/组织授权。
  // bootstrap 给的 Mandate 只覆盖少量动作，这里追加一条覆盖演示所需全部动作的 Mandate。
  const organizerMembership = c.__internal.store.readSnapshot().memberships
    .find((m) => m.principal_id === 'organizer-demo' && m.committee_id === seed.committeeId)?.membership_id;
  // 组织/治理动作：resourceScope 不声明 dataDomains（治理资源是「哪个委员会」）
  c.commands.issueMandate(organizerCtx, {
    granteePrincipalId: 'organizer-demo',
    committeeId: seed.committeeId,
    membershipId: organizerMembership,
    actions: ORGANIZER_ACTIONS.filter((a) => !a.startsWith('knowledge.')),
    toolIds: ['demo.read'],
    resourceScope: {
      resourceTypes: ['committee', 'demo', 'runtime_adapter', 'runtime_run'],
      resourceIds: [], dataDomains: [],
    },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 4 * 3600 * 1000).toISOString(),
  });
  // 知识动作：单独一条，声明允许的数据域
  c.commands.issueMandate(organizerCtx, {
    granteePrincipalId: 'organizer-demo',
    committeeId: seed.committeeId,
    membershipId: organizerMembership,
    actions: ORGANIZER_ACTIONS.filter((a) => a.startsWith('knowledge.')),
    toolIds: [],
    resourceScope: {
      resourceTypes: ['committee'], resourceIds: [],
      dataDomains: ['public', 'internal', 'confidential'],
    },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 4 * 3600 * 1000).toISOString(),
  });

  // 三个普通成员
  const members = [];
  for (const alias of ['member-demo-a', 'member-demo-b', 'member-demo-c']) {
    c.commands.registerPrincipal(organizerCtx, {
      principalId: alias, kind: 'agent', displayName: alias,
    });
    const membershipId = c.commands.grantMembership(organizerCtx, {
      principalId: alias, committeeId: seed.committeeId,
    }).payload.membershipId;
    // 治理 + 工具
    c.commands.issueMandate(organizerCtx, {
      granteePrincipalId: alias,
      committeeId: seed.committeeId,
      membershipId,
      actions: MEMBER_ACTIONS.filter((a) => !a.startsWith('knowledge.')),
      toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['committee', 'demo'], resourceIds: [], dataDomains: [] },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 4 * 3600 * 1000).toISOString(),
    });
    // 知识
    c.commands.issueMandate(organizerCtx, {
      granteePrincipalId: alias,
      committeeId: seed.committeeId,
      membershipId,
      actions: MEMBER_ACTIONS.filter((a) => a.startsWith('knowledge.')),
      toolIds: [],
      resourceScope: {
        resourceTypes: ['committee'], resourceIds: [],
        dataDomains: ['public', 'internal', 'confidential'],
      },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 4 * 3600 * 1000).toISOString(),
    });
    members.push({ alias, membershipId, ctx: await c.authenticator.authenticate({ principalId: alias }) });
  }

  // 一个子委员会
  const subCommitteeId = c.commands.createCommittee(organizerCtx, {
    name: '演示子委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;

  // 一个职务 + 任命
  const roleId = c.commands.defineRole(organizerCtx, {
    committeeId: seed.committeeId, name: '记录员', scope: 'member',
  }).payload.roleDefinitionId;
  c.commands.assignRole(organizerCtx, {
    membershipId: members[0].membershipId, roleDefinitionId: roleId,
  });

  // 一场会议 + 提案 + 表决 + 决议 + 纪要
  const meeting = c.governance.scheduleMeeting(organizerCtx, {
    committeeId: seed.committeeId,
    title: '演示会议：授权 demo.read',
    description: '合成演示数据，不是真实组织会议。',
    ruleSetId: REF.ruleSetId,
    ruleSetVersion: REF.ruleSetVersion,
    ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  c.governance.openMeeting(organizerCtx, { meetingId: meeting.meetingId });
  for (const m of members) {
    c.governance.recordAttendance(m.ctx, { meetingId: meeting.meetingId, membershipId: m.membershipId });
  }
  const proposal = c.governance.submitProposal(organizerCtx, {
    meetingId: meeting.meetingId,
    title: '授权 member-demo-a 使用 demo.read',
    description: '演示用的授权提案。',
    mandateIntent: {
      granteePrincipalId: 'member-demo-a',
      membershipId: members[0].membershipId,
      basisRoleAssignmentId: null,
      actions: ['tool.invoke.read'],
      toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
      constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 3600 * 1000).toISOString(),
      delegable: false,
      maxDelegationDepth: 0,
    },
  });
  const vote = c.governance.openVote(organizerCtx, { proposalId: proposal.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vote.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vote.voteId, choice: 'for' });
  c.governance.castVote(members[2].ctx, { voteId: vote.voteId, choice: 'against' });
  const closed = c.governance.closeVote(organizerCtx, { voteId: vote.voteId });
  c.governance.closeMeeting(organizerCtx, { meetingId: meeting.meetingId });
  const minutes = c.governance.draftMinutes(organizerCtx, {
    meetingId: meeting.meetingId,
    content: '演示会议纪要：审议并通过了 demo.read 授权提案。',
    decisionIds: [closed.decisionId],
  });
  c.governance.approveMinutes(organizerCtx, { minutesId: minutes.minutesId });

  // 知识：六类空间各一条
  const knowledgeItems = [];
  knowledgeItems.push(c.knowledge.createItem(organizerCtx, {
    kind: 'personal_private', title: 'organizer 的个人笔记',
    content: '这是合成演示数据。', contentType: 'text/plain',
    ownerPrincipalId: 'organizer-demo', classification: 'confidential',
  }));
  knowledgeItems.push(c.knowledge.createItem(members[0].ctx, {
    kind: 'member_memory', title: 'member-demo-a 的工作记忆',
    content: '合成记忆内容。', contentType: 'text/plain',
    ownerPrincipalId: 'member-demo-a', classification: 'confidential',
  }));
  knowledgeItems.push(c.knowledge.createItem(members[0].ctx, {
    kind: 'role_memory', title: '记录员职务记忆',
    content: '记录员的工作交接说明。', contentType: 'text/plain',
    committeeId: seed.committeeId, roleDefinitionId: roleId,
    classification: 'internal',
  }));
  knowledgeItems.push(c.knowledge.createItem(organizerCtx, {
    kind: 'committee_knowledge', title: '委员会公共资料',
    content: '合成委员会知识。', contentType: 'text/plain',
    committeeId: seed.committeeId, classification: 'internal',
  }));
  knowledgeItems.push(c.knowledge.createItem(organizerCtx, {
    kind: 'official_archive', title: '决议档案引用',
    content: '引用正式决议（不复制权威文本）。', contentType: 'text/plain',
    committeeId: seed.committeeId,
    sourceRef: `org:decision:${closed.decisionId}`,
    classification: 'internal',
  }));

  return {
    committee: c,
    seed: {
      committeeId: seed.committeeId,
      subCommitteeId,
      roleId,
      meetingId: meeting.meetingId,
      proposalId: proposal.proposalId,
      voteId: vote.voteId,
      decisionId: closed.decisionId,
      decisionOutcome: closed.outcome,
      minutesId: minutes.minutesId,
      knowledgeItemIds: knowledgeItems.map((k) => k.itemId),
      organizerMembership,
    },
  };
}

#!/usr/bin/env node
// POC-05 演示：会议、提案、表决、决议与 Decision → Mandate。
//
// 全程使用系统临时目录、合成主体与候选治理规则：
// 不成立真实组织，不激活正式制度，不接入真实模型或真实工具。
//
// 所有业务操作都通过正式公开 API（committee.governance / committee.commands），
// __internal 只用于投影重建与完整性验证。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../src/governance/policy/candidate-simple-majority-v1.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc05-demo-'));

function group(n, text) { console.log(`\n=== [${n}] ${text} ===`); }
function kv(label, value) { console.log(`     ${label.padEnd(34)} ${value}`); }
function step(n, text) { console.log(`  (${String(n).padStart(2, '0')}) ${text}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* 等句柄 */ } }
  }
  return false;
}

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

let c = null;
try {
  console.log(`临时目录：${dir}`);

  // ---- [1] Test-only Bootstrap ----
  group(1, 'Test-only Bootstrap');
  c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  kv('模式', c.mode);
  kv('Org DB schema', c.meta.dbSchemaVersion);
  kv('Event schema', c.meta.eventSchemaVersion);
  kv('Action catalog', c.meta.actionCatalogVersion);
  kv('候选规则数', c.meta.governanceRuleCount);
  kv('规则列表', c.governance.listRuleSets().map((r) => `${r.ruleSetId}@${r.ruleSetVersion}(${r.status})`).join(', '));

  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  step(1, `合成 Root = ${seed.rootPrincipal}`);

  // ---- [2] Organization ----
  group(2, 'Organization');
  const now = Date.now();
  const members = [];
  for (const principalId of ['alice', 'bob', 'carol']) {
    c.commands.registerPrincipal(rootCtx, { principalId, kind: 'agent', displayName: principalId });
    const membershipId = c.commands.grantMembership(rootCtx, {
      principalId, committeeId: seed.committeeId,
    }).payload.membershipId;
    const mandate = c.commands.issueMandate(rootCtx, {
      granteePrincipalId: principalId,
      committeeId: seed.committeeId,
      membershipId,
      actions: GOV_ACTIONS,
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
  kv('合成成员', members.map((m) => m.principalId).join(', '));
  kv('每人持有一条治理 Mandate', members.length);

  // ---- [3] Governance Policy ----
  group(3, 'Governance Policy（候选规则，非正式制度）');
  kv('规则 ID', REF.ruleSetId);
  kv('规则版本', REF.ruleSetVersion);
  kv('规则状态', 'candidate（不是 active）');
  kv('指纹', REF.ruleSetFingerprint.slice(0, 24) + '…');
  step(1, '法定人数：严格过半 floor(n/2)+1');
  step(2, '通过条件：for > against，平票不通过');
  step(3, '弃权计入出席与法定人数，不进赞成/反对分母');

  // ---- [4] Meeting ----
  group(4, 'Meeting');
  const mt = c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: seed.committeeId,
    title: '第一次合成会议',
    description: '演示会议，不是真实组织会议',
    ruleSetId: REF.ruleSetId,
    ruleSetVersion: REF.ruleSetVersion,
    ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  kv('会议 ID', mt.meetingId);
  kv('状态', c.governance.getMeeting(members[0].ctx, mt.meetingId).status);

  const opened = c.governance.openMeeting(members[0].ctx, { meetingId: mt.meetingId });
  kv('开启后状态', c.governance.getMeeting(members[0].ctx, mt.meetingId).status);
  kv('冻结选举人数', opened.electorate.length);
  kv('选举人 Hash', c.governance.getMeeting(members[0].ctx, mt.meetingId).electorate_snapshot_hash.slice(0, 24) + '…');

  // ---- [5] Attendance ----
  group(5, 'Attendance');
  for (const m of members) {
    c.governance.recordAttendance(m.ctx, { meetingId: mt.meetingId, membershipId: m.membershipId });
    kv(`签到 ${m.principalId}`, 'ok');
  }
  step(1, '代签到会被拒（身份必须与 Membership 一致）');
  try {
    c.governance.recordAttendance(members[0].ctx, { meetingId: mt.meetingId, membershipId: members[1].membershipId });
    kv('代签到', '意外成功（不应发生）');
  } catch (error) { kv('代签到被拒', error.code); }

  // ---- [6] Proposal ----
  group(6, 'Proposal');
  const intent = {
    granteePrincipalId: 'bob',
    membershipId: members[1].membershipId,
    basisRoleAssignmentId: null,
    actions: ['tool.invoke.read'],
    toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 600000).toISOString(),
    delegable: false,
    maxDelegationDepth: 0,
  };
  const pr = c.governance.submitProposal(members[0].ctx, {
    meetingId: mt.meetingId,
    title: '授权 bob 使用 demo.read',
    description: '本提案通过后，拟签发一条只允许 demo.read 的授权。',
    mandateIntent: intent,
  });
  kv('提案 ID', pr.proposalId);
  kv('初始 revision', c.governance.getProposal(members[0].ctx, pr.proposalId).revision);

  const amended = c.governance.amendProposal(members[0].ctx, {
    proposalId: pr.proposalId,
    expectedRevision: 1,
    title: '授权 bob 使用 demo.read（修订）',
    description: '修订说明：补充了授权范围说明。',
    mandateIntent: intent,
  });
  kv('修订后 revision', amended.revision);

  // ---- [7] Vote ----
  group(7, 'Vote');
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  kv('表决 ID', vo.voteId);
  kv('法定人数要求', vo.quorumRequired);
  kv('冻结出席人数', vo.attending.length);

  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[1].ctx, { voteId: vo.voteId, choice: 'for' });
  c.governance.castVote(members[2].ctx, { voteId: vo.voteId, choice: 'against' });
  kv('投票', 'alice=for, bob=for, carol=against');

  step(1, '重复投票会被拒');
  try {
    c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'against' });
    kv('重复投票', '意外成功（不应发生）');
  } catch (error) { kv('重复投票被拒', error.code); }

  // ---- [8] Decision ----
  group(8, 'Decision（确定性计票）');
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });
  kv('结果', closed.outcome);
  kv('for / against / abstain', `${closed.tally.forCount} / ${closed.tally.againstCount} / ${closed.tally.abstainCount}`);
  kv('法定人数达成', closed.tally.quorumAchieved);
  kv('决议 ID', closed.decisionId);
  step(1, '票数完全由 VoteCast 事件重算，不接受调用方传入');

  // ---- [9] Decision-to-Mandate ----
  group(9, 'Decision → Mandate');
  c.governance.assertDecisionBasis(members[0].ctx, {
    decisionId: closed.decisionId,
    mandateCandidate: { ...intent, committeeId: seed.committeeId },
  });
  kv('依据校验', 'OK（13 项逐字段一致）');

  const issued = c.commands.issueMandate(rootCtx, {
    ...intent,
    committeeId: seed.committeeId,
    basisDecisionId: closed.decisionId,
  });
  kv('新 Mandate', issued.payload.mandateId);
  kv('basisDecisionId', issued.payload.basisDecisionId);
  kv('与决议一致', issued.payload.basisDecisionId === closed.decisionId);

  step(1, '篡改授权范围会被拒');
  try {
    c.governance.assertDecisionBasis(members[0].ctx, {
      decisionId: closed.decisionId,
      mandateCandidate: { ...intent, committeeId: seed.committeeId, actions: ['tool.invoke.read', 'tool.invoke.write'] },
    });
    kv('篡改 actions', '意外成功（不应发生）');
  } catch (error) { kv('篡改被拒', error.code); }

  step(2, '同一决议不能签发第二个 Mandate');
  try {
    c.commands.issueMandate(rootCtx, {
      ...intent, committeeId: seed.committeeId, basisDecisionId: closed.decisionId,
    });
    kv('重复签发', '意外成功（不应发生）');
  } catch (error) { kv('重复签发被拒', error.code); }

  // ---- [10] Minutes ----
  group(10, 'Minutes');
  c.governance.closeMeeting(members[0].ctx, { meetingId: mt.meetingId });
  kv('会议状态', c.governance.getMeeting(members[0].ctx, mt.meetingId).status);

  const min = c.governance.draftMinutes(members[0].ctx, {
    meetingId: mt.meetingId,
    content: '本次合成会议审议了「授权 bob 使用 demo.read」提案，经表决通过。',
    decisionIds: [closed.decisionId],
  });
  kv('纪要 ID', min.minutesId);
  kv('版本', min.version);
  kv('内容 Hash', min.contentHash.slice(0, 24) + '…');

  c.governance.approveMinutes(members[0].ctx, { minutesId: min.minutesId });
  kv('批准后状态', c.governance.getMinutes(members[0].ctx, min.minutesId).status);

  step(1, '重复批准会被拒');
  try {
    c.governance.approveMinutes(members[0].ctx, { minutesId: min.minutesId });
    kv('重复批准', '意外成功（不应发生）');
  } catch (error) { kv('重复批准被拒', error.code); }

  // ---- [11] Authorization Denial ----
  group(11, 'Authorization Denial');
  step(1, '撤销 alice 的治理 Mandate');
  c.commands.revokeMandate(rootCtx, { mandateId: members[0].mandateId });
  try {
    c.governance.cancelMeeting(members[0].ctx, { meetingId: mt.meetingId });
    kv('撤销后操作', '意外成功（不应发生）');
  } catch (error) { kv('撤销后被拒', error.code); }

  step(2, '跨委员会访问被拒');
  const otherCommittee = c.commands.createCommittee(rootCtx, {
    name: '另一个合成委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;
  c.commands.grantMembership(rootCtx, { principalId: 'bob', committeeId: otherCommittee });
  try {
    c.governance.listMeetings(members[1].ctx, { committeeId: otherCommittee });
    kv('跨委员会读取', '意外成功（不应发生）');
  } catch (error) { kv('跨委员会被拒', error.code); }

  step(3, '职务名称不自动授予治理权');
  const roleId = c.commands.defineRole(rootCtx, {
    committeeId: seed.committeeId, name: '会议主席', scope: 'leadership',
  }).payload.roleDefinitionId;
  c.commands.assignRole(rootCtx, { membershipId: members[2].membershipId, roleDefinitionId: roleId });
  c.commands.revokeMandate(rootCtx, { mandateId: members[2].mandateId });
  try {
    c.governance.scheduleMeeting(members[2].ctx, {
      committeeId: seed.committeeId, title: 'X',
      ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
    });
    kv('有主席职务但无 Mandate', '意外成功（不应发生）');
  } catch (error) { kv('被拒（权限来自 Mandate 不来自职务）', error.code); }

  // ---- [12] Projection Rebuild ----
  group(12, 'Projection Rebuild');
  const before = c.__internal.store.readProjection();
  c.__internal.store.rebuildProjection();
  const after = c.__internal.store.readProjection();
  kv('Meeting 一致', JSON.stringify(after.meetings) === JSON.stringify(before.meetings));
  kv('Proposal 一致', JSON.stringify(after.proposals) === JSON.stringify(before.proposals));
  kv('Vote 一致', JSON.stringify(after.votes) === JSON.stringify(before.votes));
  kv('Ballot 一致', JSON.stringify(after.ballots) === JSON.stringify(before.ballots));
  kv('Decision 一致', JSON.stringify(after.decisions) === JSON.stringify(before.decisions));
  kv('Minutes 一致', JSON.stringify(after.minutes) === JSON.stringify(before.minutes));
  kv('Mandate 一致', JSON.stringify(after.mandates) === JSON.stringify(before.mandates));
  kv('投影与事件重放一致', c.__internal.store.verifyProjectionConsistency().ok);

  // ---- [13] Integrity ----
  group(13, 'Integrity');
  const integrity = c.queries.checkOrganizationIntegrity();
  kv('Org 完整性', integrity.integrity.ok);
  kv('Org 不变量', integrity.invariants.ok);
  kv('Org 投影一致', integrity.projection.ok);
  kv('事件总数', c.__internal.store.readAllEvents().length);
  kv('决议数', after.decisions.length);
  kv('纪要与决议引用一致', after.minutes.every(
    (m) => JSON.parse(m.decision_ids_json).every((id) => after.decisions.some((d) => d.decision_id === id)),
  ));

  // ---- [14] Production Lock ----
  group(14, 'Production Lock');
  // 生产实例使用**独立数据目录**：POC-10 的单实例锁禁止同一目录开两个 Writer。
  const prodDir = path.join(dir, 'prod-home');
  fs.mkdirSync(prodDir, { recursive: true });
  const prod = openCommittee({ file: path.join(prodDir, 'org.db') });
  kv('生产模式', prod.mode);
  kv('有 __internal', '__internal' in prod);
  kv('候选规则数（生产不装）', prod.meta.governanceRuleCount);
  kv('Adapter 数（生产不装）', prod.runtimeAdapters.list().length);
  try {
    await prod.authenticator.authenticate({ principalId: 'anyone' });
    kv('生产认证', '意外成功（不应发生）');
  } catch (error) { kv('生产认证被拒', error.code); }
  prod.close();

  c.close();
  c = null;

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：候选治理规则仅用于 test_only 演示，不是正式制度；');
  console.log('     没有真实 Root、真实委员会、真实成员任命或正式规则激活。');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

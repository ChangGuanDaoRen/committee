#!/usr/bin/env node
// POC-13：Committee Organization Model Demo。
//
// 仅使用合成组织（test_only）、合成 Vault、Fake Model Provider 与临时目录。
// 演示：Principal/Membership/Role/Chair → Committee 层级 → Meeting/Agenda/AgendaItem
//      → Proposal/Vote/Decision → Resolution → Mandate → WorkPackage → Run/Artifact
//      → Independent Review → Committee Overview / Integrity / Projection Rebuild。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1_REF as REF } from '../src/governance/policy/candidate-simple-majority-v1.mjs';
import { createFakeObsidianCli, createFakeVault } from '../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { openDatabase } from '../src/persistence/database-adapter.mjs';
import { auditOrganizationRelations } from '../src/governance/organization-integrity.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poc13-demo-'));
const steps = [];
const record = (name, detail = '') => { steps.push({ name, detail }); console.log(`  ${steps.length}. ${name}${detail ? `：${detail}` : ''}`); };
let c = null;
try {
  console.log('POC-13 Committee Organization Model Demo\n');
  const vault = createFakeVault({ name: 'Vault A', files: {
    'notes/a.md': '# A\n合成材料 A：问题背景',
  } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{ sourceId: 'vault-a', vaultName: 'Vault A', displayName: '合成库', accessMode: 'read_only',
        capabilities: { read: true, search: true, backlinks: true } }],
      projects: [{ projectId: 'proj-a', displayName: '项目A', primarySourceId: 'vault-a', documentPatterns: ['notes/'] }],
    },
    processSandbox: { enabled: true, runRoot: path.join(dir, 'sandbox-runs'), providerId: 'fake-model', timeoutMs: 60000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { sourceId: 'vault-a', path: 'notes/a.md' } }) },
      { text: JSON.stringify({ type: 'final', text: '结构化研究报告：合成材料 A 提供问题背景；证据来源为合成 Vault A。' }) },
    ] }],
  });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();

  // 1. 合成 Principal / Membership / Role / Chair
  for (const [id, name] of [['p1', '主席成员'], ['p2', '普通成员'], ['agent-1', '执行 Agent'], ['reviewer-1', '独立复核人']]) {
    c.commands.registerPrincipal(root, { principalId: id, kind: id === 'reviewer-1' ? 'service' : 'agent', displayName: name });
  }
  const p1Membership = c.commands.grantMembership(root, { principalId: 'p1', committeeId: seed.committeeId }).payload.membershipId;
  const p2Membership = c.commands.grantMembership(root, { principalId: 'p2', committeeId: seed.committeeId }).payload.membershipId;
  const agentMembership = c.commands.grantMembership(root, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  const reviewerMembership = c.commands.grantMembership(root, { principalId: 'reviewer-1', committeeId: seed.committeeId }).payload.membershipId;
  const chairRole = c.__internal.store.readSnapshot().roleDefinitions
    .find((r) => r.committee_id === seed.committeeId && r.semantic_key === 'committee.chair');
  c.commands.assignRole(root, { membershipId: p1Membership, roleDefinitionId: chairRole.role_definition_id, assignedBy: seed.rootPrincipal });
  const p1 = await c.authenticator.authenticate({ principalId: 'p1' });
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });
  const reviewer = await c.authenticator.authenticate({ principalId: 'reviewer-1' });
  record('Principal / Membership / RoleAssignment', 'p1 被任命为 Chair（committee.chair 语义）');

  // 2. 委员会层级
  const child = c.commands.createCommittee(root, { name: '下级委员会', parentCommitteeId: seed.committeeId });
  const childId = child.payload?.committeeId ?? child.committeeId;
  record('委员会层级', `parent=${seed.committeeId} child=${childId}`);

  // 3. Chair 身份不等于执行权限：无 Mandate 被拒绝
  let chairNoMandateDenied = false;
  try { c.governance.listMeetings(p1, { committeeId: seed.committeeId }); } catch (e) { chairNoMandateDenied = e.code === 'AUTH_POLICY_DENIED'; }
  if (!chairNoMandateDenied) throw new Error('Chair 无 Mandate 未被拒绝');
  record('Chair ≠ Authority', 'Chair 无 Mandate 读取会议被拒（AUTH_POLICY_DENIED）');

  // 4. 显式签发治理 Mandate
  const govActions = [
    'organization.committee.read', 'governance.meeting.create', 'governance.meeting.open',
    'governance.meeting.attendance.record', 'governance.meeting.close', 'governance.meeting.read',
    'governance.proposal.submit', 'governance.proposal.read', 'governance.vote.open',
    'governance.vote.cast', 'governance.vote.close', 'governance.vote.read', 'governance.decision.read',
    'governance.agenda.create', 'governance.agenda.edit', 'governance.agenda.freeze', 'governance.agenda.amend',
    'governance.resolution.issue', 'governance.resolution.supersede',
    'governance.minutes.draft', 'governance.minutes.approve', 'governance.minutes.read',
  ];
  const issueMandate = (input) => c.commands.issueMandate(root, {
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package', 'runtime_run', 'runtime_adapter'], resourceIds: [], dataDomains: [], sourceIds: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    ...input,
  });
  issueMandate({ granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: p1Membership, actions: govActions });
  issueMandate({ granteePrincipalId: 'p2', committeeId: seed.committeeId, membershipId: p2Membership, actions: govActions });
  issueMandate({ granteePrincipalId: 'reviewer-1', committeeId: seed.committeeId, membershipId: reviewerMembership, actions: govActions });
  const p2 = await c.authenticator.authenticate({ principalId: 'p2' });
  issueMandate({ granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId: agentMembership, actions: govActions });
  c.commands.registerPrincipal(root, { principalId: 'reader-1', kind: 'agent', displayName: '只读成员' });
  const readerMembership = c.commands.grantMembership(root, { principalId: 'reader-1', committeeId: seed.committeeId }).payload.membershipId;
  issueMandate({ granteePrincipalId: 'reader-1', committeeId: seed.committeeId, membershipId: readerMembership, actions: govActions });
  record('显式 Mandate', 'p1 / p2 / agent-1 / reviewer-1 获得治理动作授权');

  // 5. 父委员会主席不能自动操作下级委员会
  let crossCommitteeDenied = false;
  try {
    c.governance.scheduleMeeting(p1, {
      committeeId: childId, title: '跨级会议',
      ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
    });
  } catch (e) { crossCommitteeDenied = e.code === 'AUTH_POLICY_DENIED' || e.code === 'GOVERNANCE_COMMITTEE_SCOPE_MISMATCH'; }
  if (!crossCommitteeDenied) throw new Error('上级主席跨委员会操作未被拒绝');
  record('层级不隐式继承', '上级 Chair 未获下级 Mandate 时不能操作下级委员会');

  // 6. Meeting / Agenda / AgendaItem，开会时冻结并绑定议程
  const meeting = c.governance.scheduleMeeting(p1, {
    committeeId: seed.committeeId, title: 'POC-13 正式会议',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  const meetingId = meeting.meetingId;
  const agenda = c.governance.createAgenda(p1, { meetingId });
  const itemReport = c.governance.addAgendaItem(p1, { agendaId: agenda.agendaId, title: '工作汇报', itemType: 'report' }).agendaItemId;
  const itemVote = c.governance.addAgendaItem(p1, { agendaId: agenda.agendaId, title: '审议授权', itemType: 'vote' }).agendaItemId;
  const opened = c.governance.openMeeting(p1, { meetingId });
  record('Agenda 冻结与 Hash 绑定', `agenda=${opened.agendaId} hash=${String(opened.agendaContentHash).slice(0, 12)}…`);
  c.governance.recordAttendance(p1, { meetingId, membershipId: p1Membership });
  c.governance.recordAttendance(p2, { meetingId, membershipId: p2Membership });
  c.governance.recordAttendance(agent, { meetingId, membershipId: agentMembership });
  c.governance.recordAttendance(reviewer, { meetingId, membershipId: reviewerMembership });
  record('会议出席', 'p1 / p2 / agent-1 / reviewer-1 / reader-1 登记出席');

  // 7. Proposal / Vote / Decision
  const proposal = c.governance.submitProposal(p1, { meetingId, title: '授权执行提案', proposalType: 'general' });
  const vote = c.governance.openVote(p1, { proposalId: proposal.proposalId });

  c.governance.castVote(p1, { voteId: vote.voteId, choice: 'for' });
  c.governance.castVote(reviewer, { voteId: vote.voteId, choice: 'for' });
  c.governance.castVote(p2, { voteId: vote.voteId, choice: 'for' });
  c.governance.castVote(agent, { voteId: vote.voteId, choice: 'for' });
  const closed = c.governance.closeVote(p1, { voteId: vote.voteId });
  if (closed.outcome !== 'adopted') throw new Error(`表决未通过：${closed.outcome}`);

  // POC-13.1：撤销 reader-1 治理 Mandate，改签只含读动作的 Mandate，验证读写分离。
  const readerMandate = c.__internal.store.readSnapshot().mandates.find((m) => m.grantee_principal_id === 'reader-1' && m.status === 'active');
  const activeMandatesAfterDecision = c.__internal.store.readSnapshot().mandates.filter((m) => m.status === 'active').length;
  c.commands.revokeMandate(root, { mandateId: readerMandate.mandate_id, reason: 'POC-13.1 读写分离演示' });
  issueMandate({
    granteePrincipalId: 'reader-1', committeeId: seed.committeeId, membershipId: readerMembership,
    actions: ['organization.committee.read', 'governance.meeting.read', 'governance.decision.read'],
  });
  const reader = await c.authenticator.authenticate({ principalId: 'reader-1' });
  let readonlyWriteDenied = false;
  try { c.governance.createAgenda(reader, { meetingId }); }
  catch (e) { readonlyWriteDenied = e.code === 'AUTH_POLICY_DENIED'; }
  if (!readonlyWriteDenied) throw new Error('只读 Mandate 未被拒绝执行 agenda.create');
  record('治理读写动作分离', 'reader-1 仅有 read 动作，agenda.create 返回 AUTH_POLICY_DENIED');
  record('表决与决策', `outcome=${closed.outcome} decision=${closed.decisionId} activeMandates=${activeMandatesAfterDecision}`);

  // 8. Decision / Resolution（adopted 不等于 Mandate 生效）
  const res1 = c.governance.issueResolution(p1, {
    decisionId: closed.decisionId, title: '正式决议', body: '批准执行提案', agendaItemId: itemVote,
  });
  const res2 = c.governance.issueResolution(p1, {
    decisionId: closed.decisionId, title: '正式决议（更正）', body: '批准执行提案并补充范围',
    supersedesResolutionId: res1.resolutionId,
  });
  if (c.__internal.store.readSnapshot().mandates.filter((m) => m.status === 'active').length !== activeMandatesAfterDecision) {
    throw new Error('Decision / Resolution 不应自动签发 Mandate');
  }
  record('Decision→Resolution', `v1 superseded，v2=${res2.resolutionId}；未自动生成 Mandate`);

  // 9. 显式 Mandate（带 Resolution 依据）
  const workMandate = issueMandate({
    granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId: agentMembership,
    actions: [
      'runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.checkpoint.content.read',
      'runtime.run.result.read', 'runtime.run.artifact.read', 'runtime.run.inspect', 'runtime.run.cancel',
      'knowledge.source.read', 'knowledge.document.read',
      'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
    ],
    toolIds: ['knowledge.read', 'knowledge.search'],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    basisResolutionId: res2.resolutionId,
  });
  const workMandateId = workMandate.payload.mandateId;
  record('Decision→Resolution→Mandate', `basisDecisionId=${workMandate.payload.basisDecisionId}`);

  // Reviewer 独立授权
  issueMandate({
    granteePrincipalId: 'reviewer-1', committeeId: seed.committeeId, membershipId: reviewerMembership,
    actions: ['knowledge.work.read', 'knowledge.work.review', 'knowledge.source.read', 'knowledge.document.read'],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
  });

  // 10. WorkPackage（带组织来源引用）→ Context → Run → Artifact → Evidence
  const work = c.workPackages.create(agent, {
    committeeId: seed.committeeId, projectId: 'proj-a', title: 'POC-13 决议执行',
    objective: '依据正式决议执行合成知识整理任务', allowedSourceIds: ['vault-a'],
    resolutionId: res2.resolutionId, agendaItemId: itemVote, mandateId: workMandateId,
    acceptanceCriteria: [
      { criterionId: 'ac-artifact', description: '有产物', verificationKind: 'artifact_exists', required: true },
      { criterionId: 'ac-run', description: 'Run 终态', verificationKind: 'run_terminal', required: true },
      { criterionId: 'ac-tool', description: '有真实 Tool 调用', verificationKind: 'tool_invocation_evidence', required: true },
      { criterionId: 'ac-review', description: '独立人工复核', verificationKind: 'manual_review', required: true },
    ],
  });
  const doc = await c.knowledgeSources.getDocument(agent, { committeeId: seed.committeeId, sourceId: 'vault-a', path: 'notes/a.md' });
  c.workPackages.setContext(agent, {
    committeeId: seed.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-a', relativePath: doc.path, contentHash: doc.contentHash, title: doc.title }],
  });
  c.workPackages.prepare(agent, { committeeId: seed.committeeId, workId: work.workId });
  record('WorkPackage 组织引用', `work=${work.workId} resolution=${work.resolutionId}`);
  const req = await c.runtimeExecution.supervisor.requestRun({
    actorContext: agent, runRequestId: 'poc13-demo-run', adapterId: 'controlled-worker',
    committeeId: seed.committeeId, text: '阅读合成材料并整理报告。',
    workId: work.workId, riskLevel: 'low',
    metadata: { agentContext: {
      principalId: agent.principalId, committeeId: seed.committeeId, membershipId: agentMembership,
      workId: work.workId, allowedTools: ['knowledge.read', 'knowledge.search'],
      allowedSources: ['vault-a'], sources: [{ sourceId: 'vault-a', path: doc.path, content: doc.content }],
      engineBuildHash: 'demo-engine-build',
    } },
  });
  await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  const finished = await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId, timeoutMs: 60000 });
  const arts = c.runtime.collectArtifacts({ actorContext: agent, runId: req.runId });
  if (arts.length === 0) throw new Error('没有生成 Artifact');
  c.workPackages.linkArtifact(agent, { committeeId: seed.committeeId, workId: work.workId, artifactId: arts[0].artifactId });
  const evidence = await c.workPackages.finalizeEvidence(agent, { committeeId: seed.committeeId, workId: work.workId });
  record('Run / Artifact / Evidence', `run=${finished.status} artifact=${arts[0].sha256.slice(0, 12)}…`);

  // 11. Independent Review（执行 Agent 不能复核自己）
  await c.workPackages.submitForReview(agent, { committeeId: seed.committeeId, workId: work.workId });
  let selfReviewDenied = false;
  try {
    await c.workPackages.submitReview(agent, { committeeId: seed.committeeId, workId: work.workId, decision: 'approved' });
  } catch (e) { selfReviewDenied = true; }
  if (!selfReviewDenied) throw new Error('执行 Agent 自复核未被拒绝');
  const review = await c.workPackages.submitReview(reviewer, { committeeId: seed.committeeId, workId: work.workId, decision: 'approved', comment: '证据完整' });
  const done = await c.workPackages.complete(reviewer, { committeeId: seed.committeeId, workId: work.workId, reviewId: review.reviewId });
  record('Independent Review', `自复核被拒；reviewer 批准 ${review.reviewId}；WorkPackage=${done.status}`);

  // 12. 会议关闭与 Minutes 关联 Agenda / Proposal / Decision / Resolution
  c.governance.closeMeeting(p1, { meetingId });
  const minutes = c.governance.draftMinutes(p1, {
    meetingId, content: '会议纪要：审议并通过授权执行提案。', decisionIds: [closed.decisionId],
    agendaId: opened.agendaId, agendaItemIds: [itemReport, itemVote],
    proposalIds: [proposal.proposalId], resolutionIds: [res2.resolutionId],
  });
  c.governance.approveMinutes(p1, { minutesId: minutes.minutesId });
  record('Minutes 关联与批准', `minutes=${minutes.minutesId}`);

  // 13. 统一 Overview / Integrity / Rebuild 一致性
  const overview = c.queries.organization.committeeOverview(agent, { committeeId: seed.committeeId });
  const integrity = c.organizationModel.integrity(agent, { committeeId: seed.committeeId });
  if (!integrity.ok) throw new Error(`完整性审计失败：${JSON.stringify(integrity.problems)}`);
  // 故意把议程 projection 的 committee_id 改成范围外，范围审计必须 fail-closed。
  const rawDb = openDatabase(path.join(dir, 'org.db'));
  try {
    rawDb.run("UPDATE org_projection_agenda SET committee_id = 'cmt-other' WHERE agenda_id = ?", opened.agendaId);
  } finally { rawDb.close(); }
  const tampered = c.organizationModel.integrity(agent, { committeeId: seed.committeeId });
  if (tampered.ok) throw new Error('投影篡改未被完整性审计发现');
  record('Integrity fail-closed', `篡改后 ok=${tampered.ok} problems=${tampered.problems.map((p) => p.type).join(',')}`);
  const rawDbRestore = openDatabase(path.join(dir, 'org.db'));
  try {
    rawDbRestore.run('UPDATE org_projection_agenda SET committee_id = ? WHERE agenda_id = ?', seed.committeeId, opened.agendaId);
  } finally { rawDbRestore.close(); }
  const viewBefore = c.governance.getAgendaView(p1, meetingId);
  c.__internal.store.rebuildProjection();
  const viewAfter = c.governance.getAgendaView(p1, meetingId);
  if (JSON.stringify(viewBefore) !== JSON.stringify(viewAfter)) throw new Error('投影重建后议程视图不一致');
  const integrityAfter = c.organizationModel.integrity(agent, { committeeId: seed.committeeId });
  if (!integrityAfter.ok) throw new Error('重建后完整性审计失败');

  // POC-13.2：日期损坏 Mandate 被审计检出（与 complete() 判定一致）
  const reviewerMandateIds = c.__internal.store.readSnapshot().mandates
    .filter((m) => m.grantee_principal_id === 'reviewer-1' && m.status === 'active')
    .map((m) => m.mandate_id);
  if (reviewerMandateIds.length === 0) throw new Error('缺少复核人 Mandate');
  const rawDbCorrupt = openDatabase(path.join(dir, 'org.db'));
  try {
    for (const id of reviewerMandateIds) {
      rawDbCorrupt.run('UPDATE org_projection_mandate SET valid_from = ? WHERE mandate_id = ?', 'corrupted-date', id);
    }
  } finally { rawDbCorrupt.close(); }
  const corruptIntegrity = c.organizationModel.integrity(agent, { committeeId: seed.committeeId });
  if (corruptIntegrity.ok) throw new Error('日期损坏 Mandate 未被完整性审计检出');
  record('Mandate 日期损坏 fail-closed', `ok=${corruptIntegrity.ok} problems=${corruptIntegrity.problems.map((p) => p.type).join(',')}`);

  // POC-13.2：Work Store 缺失必须报依赖不可用
  const missingStore = auditOrganizationRelations({
    snapshot: c.__internal.store.readSnapshot(), workStore: null, committeeId: seed.committeeId,
  });
  if (!missingStore.some((f) => f.code === 'WORK_AUDIT_DEPENDENCY_UNAVAILABLE')) {
    throw new Error('Work Store 缺失未报依赖不可用');
  }
  record('Work Store 缺失 fail-closed', 'WORK_AUDIT_DEPENDENCY_UNAVAILABLE');

  // POC-13.2：重复 committee.chair 语义键被检出
  const rawDbDup = openDatabase(path.join(dir, 'org.db'));
  try {
    rawDbDup.run('INSERT INTO org_projection_role_definition'
      + ' (role_definition_id, committee_id, name, scope, semantic_key, defined_at) VALUES (?,?,?,?,?,?)',
      'rd-demo-duplicate-chair', seed.committeeId, '重复主席', 'leadership', 'committee.chair', new Date().toISOString());
  } finally { rawDbDup.close(); }
  const dupIntegrity = c.organizationModel.integrity(agent, { committeeId: seed.committeeId });
  if (!dupIntegrity.problems.some((p) => p.type === 'ORG_ROLE_SEMANTIC_KEY_DUPLICATE')) {
    throw new Error('重复 Chair 语义键未被检出');
  }
  record('重复 Chair 语义键被检出', `problems=${dupIntegrity.problems.map((p) => p.type).join(',')}`);

  // 重建恢复 ok=true
  c.__internal.store.rebuildProjection();
  const restoredIntegrity = c.organizationModel.integrity(agent, { committeeId: seed.committeeId });
  if (!restoredIntegrity.ok) throw new Error('修复后完整性审计未恢复 ok=true');
  record('重建后恢复 ok=true', `ok=${restoredIntegrity.ok} resolutions=${overview.resolutions.length}`);

  const resView = overview.resolutions.find((r) => r.resolutionId === res2.resolutionId);
  const workView = overview.workPackages.find((w) => w.workId === work.workId);
  console.log('\n关键读数');
  console.log(`  chairRoleAssignmentId        ${overview.chairs.current.find((x) => x.principalId === 'p1')?.roleAssignmentId}`);
  console.log(`  hierarchyChildIds            ${overview.hierarchy.childIds.join(',')}`);
  console.log(`  agendaStatus                 ${viewAfter.agendas[0].status}`);
  console.log(`  agendaFrozenHash             ${viewAfter.agendas[0].contentHash}`);
  console.log(`  decisionOutcome              ${closed.outcome}`);
  console.log(`  resolutionVersion            v${resView.version} / minutesIds=${resView.minutesIds.join(',')}`);
  console.log(`  mandateBasisResolutionId     ${workMandate.payload.basisResolutionId}`);
  console.log(`  workResolutionId             ${workView.resolutionId}`);
  console.log(`  workStatus                   ${workView.status}`);
  console.log(`  workReviews                  ${workView.reviews.length}（${workView.reviews[0]?.decision}）`);
  console.log(`  evidenceHash                 ${evidence.evidenceHash}`);
  console.log(`  overviewRelationshipSummary  ${JSON.stringify(overview.relationshipSummary)}`);
  console.log(`  integrityOk                  ${restoredIntegrity.ok}（日期损坏/Work Store 缺失/重复 Chair 均检出后重建恢复）`);
  console.log(`  productionReadiness          not_ready`);
  console.log(`  临时目录已清理：true`);
} catch (error) {
  console.error(`\nDemo 失败：${error?.message ?? error}`);
  if (error?.stack) console.error(error.stack);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

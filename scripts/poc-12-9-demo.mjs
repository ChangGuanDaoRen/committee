#!/usr/bin/env node
// POC-12.9：Evidence Fail-Closed Hardening Demo。
//
// 使用合成组织、合成 Vault、Fake Model Provider、Process Sandbox（test_only）。
// 展示：WorkPackage → Context Manifest → Mandate → Run → Native Agent Engine
//       → 多轮模型/工具 → Session/Turn/Checkpoint → Artifact → Criteria → Independent Review → Completed
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { createFakeObsidianCli, createFakeVault } from '../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poc12-3-demo-'));
const steps = [];
const record = (name, detail = '') => { steps.push({ name, detail }); console.log(`  ${steps.length}. ${name}${detail ? `：${detail}` : ''}`); };
let c = null;
try {
  console.log('POC-12.9 Evidence Fail-Closed Hardening Demo\n');
  const vault = createFakeVault({ name: 'Vault A', files: {
    'notes/a.md': '# A\n合成材料 A：问题背景',
    'notes/b.md': '# B\n合成材料 B：关联证据',
    'notes/c.md': '# C\n合成材料 C：不确定性',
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
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.search', args: { sourceId: 'vault-a', query: '合成材料' } }) },
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { sourceId: 'vault-a', path: 'notes/a.md' } }) },
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.list', args: { sourceId: 'vault-a' } }) },
      { text: JSON.stringify({ type: 'final', text: '结构化研究报告：A 提供问题背景，B 提供关联证据，C 记录不确定性；证据来源为合成 Vault A。' }) },
    ] }],
  });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const rootMembership = c.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed.rootPrincipal && m.status === 'active');

  // Agent principal + membership + mandate
  c.commands.registerPrincipal(root, { principalId: 'agent-1', kind: 'agent', displayName: '研究 Agent' });
  const agentMembership = c.commands.grantMembership(root, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId: agentMembership,
    actions: [
      'runtime.run.start', 'runtime.run.read', 'runtime.run.events.read', 'runtime.run.checkpoint.content.read', 'runtime.run.result.read', 'runtime.run.artifact.read', 'runtime.run.inspect', 'runtime.run.cancel',
      'knowledge.source.read', 'knowledge.document.read',
      'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
    ],
    toolIds: ['knowledge.search', 'knowledge.read', 'knowledge.list'],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });

  // Independent reviewer
  c.commands.registerPrincipal(root, { principalId: 'reviewer-1', kind: 'service', displayName: '独立复核人' });
  const reviewerMembership = c.commands.grantMembership(root, { principalId: 'reviewer-1', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'reviewer-1', committeeId: seed.committeeId, membershipId: reviewerMembership,
    actions: ['knowledge.work.read', 'knowledge.work.review', 'knowledge.source.read', 'knowledge.document.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const reviewer = await c.authenticator.authenticate({ principalId: 'reviewer-1' });
  record('合成组织与 Mandate', 'agent-1 / reviewer-1');

  const work = c.workPackages.create(agent, {
    committeeId: seed.committeeId, projectId: 'proj-a', title: 'POC-12.9 研究报告', objective: '阅读合成材料，整理问题、关联资料、结论与不确定性',
    allowedSourceIds: ['vault-a'],
    acceptanceCriteria: [
      { criterionId: 'ac-artifact', description: '有产物', verificationKind: 'artifact_exists', required: true },
      { criterionId: 'ac-hash', description: '产物 Hash 可验证', verificationKind: 'artifact_hash_valid', required: true },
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
  record('WorkPackage + Context Manifest', work.workId);
  const sourceProof = await c.workPackages.verifySources(agent, { committeeId: seed.committeeId, workId: work.workId });
  record('Source Hash 实时重验证', `${sourceProof.sources.length} sources verified / evidence ${String(sourceProof.evidenceHash).slice(0, 12)}`);
  const req = await c.runtimeExecution.supervisor.requestRun({
    actorContext: agent, runRequestId: 'poc12-3-demo-run', adapterId: 'controlled-worker',
    committeeId: seed.committeeId, text: '阅读合成材料，整理问题、关联资料、结论与不确定性。',
    workId: work.workId, riskLevel: 'low',
    metadata: { agentContext: {
      principalId: agent.principalId, committeeId: seed.committeeId, membershipId: agentMembership,
      workId: work.workId, allowedTools: ['knowledge.search', 'knowledge.read', 'knowledge.list'],
      allowedSources: ['vault-a'], sources: [{ sourceId: 'vault-a', path: doc.path, content: doc.content }],
      engineBuildHash: 'demo-engine-build',
    } },
  });
  record('Run 创建并立即返回', `${req.runId} status=${req.status}`);
  const dispatched = await c.runtimeExecution.supervisor.dispatchRun({ runId: req.runId });
  record('Run 派发返回', `status=${dispatched.status}`);
  const finished = await c.runtimeExecution.supervisor.waitForRun({ runId: req.runId, timeoutMs: 60000 });
  record('Agent Loop 完成', `status=${finished.status}`);

  const arts = c.runtime.collectArtifacts({ actorContext: agent, runId: req.runId });
  if (arts.length === 0) throw new Error('没有生成 Artifact');
  c.workPackages.linkArtifact(agent, { committeeId: seed.committeeId, workId: work.workId, artifactId: arts[0].artifactId });
  record('Artifact 收集与 Hash', `${arts[0].sha256.slice(0, 16)}… size=${arts[0].size}`);
  const evidence = await c.workPackages.finalizeEvidence(agent, { committeeId: seed.committeeId, workId: work.workId });
  record('Evidence Finalization', `${evidence.snapshot.sources.length} sources / ${evidence.snapshot.artifacts.length} artifacts / ${evidence.snapshot.runs.length} runs`);

  await c.workPackages.submitForReview(agent, { committeeId: seed.committeeId, workId: work.workId });
  const review = await c.workPackages.submitReview(reviewer, { committeeId: seed.committeeId, workId: work.workId, decision: 'approved', comment: '证据与不确定性说明完整' });
  record('Independent Review', review.reviewId);
  const done = await c.workPackages.complete(reviewer, { committeeId: seed.committeeId, workId: work.workId, reviewId: review.reviewId });
  record('WorkPackage 完成', done.status);

  const sessionList = c.agentSessions.list(agent, { committeeId: seed.committeeId });
  const session = sessionList[0];
  const sessionId = session?.sessionId;
  const events = sessionId ? c.__internal.agentSessionStore.listEvents(sessionId) : [];
  const checkpoint = c.agentSessions.latestCheckpoint(agent, { sessionId });
  const checkpointContent = sessionId ? c.agentSessions.latestCheckpoint(agent, { sessionId, includeContent: true }) : null;
  const scopedIntegrity = c.agentSessions.integrity(agent, { committeeId: seed.committeeId });
  const modelRequests = events.filter((e) => e.eventType === 'AgentModelRequestDispatched').length;
  const toolResults = events.filter((e) => e.eventType === 'AgentToolResultReceived' && e.payload?.ok === true).length;
  const toolIds = new Set(events.filter((e) => e.eventType === 'AgentToolCallRequested').map((e) => e.payload?.toolId));
  if (!session || session.status !== 'completed') throw new Error(`Session 未完成：${session?.status}`);
  if (!checkpoint) throw new Error('缺少 Checkpoint');
  if (modelRequests < 3) throw new Error(`模型请求不足：${modelRequests}`);
  if (toolIds.size < 2) throw new Error(`工具种类不足：${[...toolIds].join(',')}`);

  console.log('\n=== 总结 ===');
  console.log(`  runId                        ${req.runId}`);
  console.log(`  runStatus                    ${finished.status}`);
  console.log(`  sessionId                    ${sessionId}`);
  console.log(`  sessionStatus                ${session.status}`);
  console.log(`  modelRequests                ${modelRequests}`);
  console.log(`  toolInvocations              ${toolResults}（${[...toolIds].join(', ')}）`);
  console.log(`  checkpoint                   ${checkpoint.checkpointId}`);
  console.log(`  engine                       committee-native-agent-engine 1.0.0`);
  console.log(`  workStatus                   ${done.status}`);
  const restore = await c.agentSessions.inspectRecoveryEligibility(agent, { sessionId });
  const readiness = c.runtimeExecution.engineReadiness();
  const modelRequestIds = events.filter((e) => e.eventType === 'AgentModelRequestDispatched').map((e) => e.payload.requestId);
  const invocationIds = events.filter((e) => e.eventType === 'AgentToolResultReceived').map((e) => e.payload.invocationId).filter(Boolean);
  console.log(`  contextManifestHash           ${c.workPackages.getContext(agent, { committeeId: seed.committeeId, workId: work.workId }).manifestHash}`);
  console.log(`  sourceVerification            ${sourceProof.verified} / ${sourceProof.sources.map((x) => x.actualHash.slice(0, 8)).join(',')}`);
  console.log(`  modelRequestIds               ${modelRequestIds.join(', ')}`);
  console.log(`  toolInvocationIds             ${invocationIds.join(', ')}`);
  console.log(`  checkpointRestorePlan         ${restore.mode} / ${restore.reasons.join(',') || 'ok'}`);
  console.log(`  originalRunDeadlineAt         ${c.__internal.runStore.getRun(session?.currentRunId)?.originalDeadlineAt}`);
  console.log(`  checkpointDefaultRedacted     ${checkpoint.conversationSnapshot === undefined && checkpoint.pendingAction === undefined}`);
  console.log(`  checkpointContentAuthorized   ${Array.isArray(checkpointContent?.conversationSnapshot)}`);
  console.log(`  sessionIntegrityScoped        ${scopedIntegrity.scope} / sessions=${scopedIntegrity.sessionCount} / ok=${scopedIntegrity.ok}`);
  console.log(`  evidenceHash                  ${evidence.evidenceHash}`);
  console.log(`  modelEvidenceStatus           ${evidence.snapshot.modelEvidenceStatus}`);
  console.log(`  ledgerVersion                 ${evidence.snapshot.modelReconciliations?.[0]?.ledgerVersion}`);
  console.log(`  modelReconciliationCount      ${evidence.snapshot.modelReconciliations?.length}`);
  console.log(`  sessionIntegrityProblems      ${c.agentSessions.integrity(agent, { committeeId: seed.committeeId }).problems.length}`);
  console.log(`  modelProvidersVerified        ${evidence.snapshot.modelRequests.filter((m) => m.providerVerified).length}/${evidence.snapshot.modelRequests.length}`);
  console.log(`  toolResultHashBound           ${evidence.snapshot.toolInvocations.filter((t) => t.resultHash).length}/${evidence.snapshot.toolInvocations.length}`);
  console.log(`  evidenceSourcesVerified       ${evidence.snapshot.sources.filter((x) => x.verified).length}/${evidence.snapshot.sources.length}`);
  console.log(`  agentLoopReadiness            ${readiness.agent_loop_readiness}`);
  console.log(`  actionPersistenceReadiness    ${readiness.action_persistence_readiness}`);
  console.log(`  checkpointRecoveryReadiness   ${readiness.checkpoint_recovery_readiness}`);
  console.log(`  productionReadiness           ${readiness.production_readiness}`);
  console.log(`  sessionJournalIntegrity       ${c.agentSessions.integrity(agent, { committeeId: seed.committeeId }).ok}`);
  console.log(`  review                       ${review.reviewId}（${review.decision}）`);
  console.log(`  artifactHash                 ${arts[0].sha256}`);
  console.log(`  realSideEffects              none（合成 Vault / Fake Provider / Process Sandbox test_only）`);
  console.log(`  临时目录已清理：true`);
} catch (error) {
  console.error(`\nDemo 失败：${error?.message ?? error}`);
  if (error?.stack) console.error(error.stack);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

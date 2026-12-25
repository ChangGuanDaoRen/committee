// WorkPackage → Run → Artifact → Review 闭环测试（POC-12）。
//
// Windows 真实 AppContainer；Linux 明确 skip。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createFakeObsidianCli, createFakeVault } from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { defaultEvidencePath, loadSandboxEvidence } from '../../src/runtime/sandbox/windows/sandbox-evidence.mjs';

const isWindows = process.platform === 'win32';
const evidence = isWindows ? loadSandboxEvidence() : null;
const skip = !isWindows
  ? 'Windows-only integration test'
  : (evidence?.status !== 'valid' ? 'Windows sandbox evidence 不可用（需先运行 sandbox:windows:test）' : false);

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poc12-work-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

async function env(t) {
  const dir = tmp(t);
  const vault = createFakeVault({ name: 'Vault A', files: { 'notes/a.md': '# A\n合成内容 A' } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: { sources: [{ sourceId: 'vault-a', vaultName: 'Vault A', displayName: 'A', accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true } }], projects: [{ projectId: 'proj-a', displayName: '项目A', primarySourceId: 'vault-a', documentPatterns: ['notes/'] }] },
    windowsSandbox: { enabled: true, runRoot: path.join(dir, 'sandbox-runs'), providerId: 'fake-model', evidencePath: defaultEvidencePath(), timeoutMs: 60000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { sourceId: 'vault-a', path: 'notes/a.md' } }) },
      { text: JSON.stringify({ type: 'final', text: '任务完成' }) },
    ] }],
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const mem = c.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed.rootPrincipal && m.status === 'active');
  const actions = [
    'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read',
    'runtime.run.inspect', 'runtime.run.cancel',
    'knowledge.source.read', 'knowledge.document.read',
    'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
  ];
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: mem.membership_id,
    actions, toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  return { c, root, seed, mem, now };
}

test('WP-RUN1：WorkPackage 准备 → Run → Artifact → Review；Agent 不能自行完成', { skip }, async (t) => {
  const { c, root, seed, mem, now } = await env(t);
  const work = c.workPackages.create(root, {
    committeeId: seed.committeeId, projectId: 'proj-a', title: 'POC-12 闭环', objective: '读取并总结',
    allowedSourceIds: ['vault-a'],
    acceptanceCriteria: [
      { criterionId: 'ac-artifact', description: '生成产物', verificationKind: 'artifact_exists', required: true },
      { criterionId: 'ac-run', description: 'Run 终态', verificationKind: 'run_terminal', required: true },
    ],
  });
  const doc = await c.knowledgeSources.getDocument(root, {
    committeeId: seed.committeeId, sourceId: 'vault-a', path: 'notes/a.md',
  });
  c.workPackages.setContext(root, {
    committeeId: seed.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-a', relativePath: doc.path, contentHash: doc.contentHash, title: doc.title }],
  });
  c.workPackages.prepare(root, { committeeId: seed.committeeId, workId: work.workId });

  const run = await c.runtime.startRun({
    actorContext: root, runRequestId: 'wp-run-1', adapterId: 'controlled-worker', text: '读取并总结', riskLevel: 'low',
    workId: work.workId,
    metadata: { agentContext: { allowedTools: ['knowledge.read'], sessionId: 'wp-session-1', principalId: root.principalId, committeeId: seed.committeeId, workId: work.workId } },
  });
  assert.equal(run.status, 'completed');
  assert.equal(c.workPackages.get(root, { committeeId: seed.committeeId, workId: work.workId }).status, 'running');
  const arts = c.runtime.collectArtifacts({ actorContext: root, runId: run.runId });
  assert.equal(arts.length, 1);
  c.workPackages.linkArtifact(root, { committeeId: seed.committeeId, workId: work.workId, artifactId: arts[0].artifactId });
  await c.workPackages.submitForReview(root, { committeeId: seed.committeeId, workId: work.workId });
  const review = c.workPackages.get(root, { committeeId: seed.committeeId, workId: work.workId });
  assert.equal(review.status, 'review_required');

  // 执行主体的 Mandate 没有 knowledge.work.review → 不能自行完成
  await assert.rejects(async () => c.workPackages.complete(root, { committeeId: seed.committeeId, workId: work.workId }),
    (e) => e.code === 'AUTH_POLICY_DENIED' || e.code === 'AUTH_MANDATE_ACTION_NOT_COVERED');

  // 独立复核人：不同 Principal + 独立 review Mandate，绑定 Review Record
  c.commands.registerPrincipal(root, { principalId: 'p-reviewer', kind: 'service', displayName: '独立复核人' });
  const rmem = c.commands.grantMembership(root, { principalId: 'p-reviewer', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'p-reviewer', committeeId: seed.committeeId, membershipId: rmem,
    actions: ['knowledge.work.read', 'knowledge.work.review', 'knowledge.source.read', 'knowledge.document.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const reviewer = await c.authenticator.authenticate({ principalId: 'p-reviewer' });
  const wrev = await c.workPackages.submitReview(reviewer, { committeeId: seed.committeeId, workId: work.workId, decision: 'approved' });
  const done = await c.workPackages.complete(reviewer, { committeeId: seed.committeeId, workId: work.workId, reviewId: wrev.reviewId });
  assert.equal(done.status, 'completed');
});

test('WP-RUN2：WorkPackage 未 prepare 时 Run 绑定失败，不派发 Worker', { skip }, async (t) => {
  const { c, root, seed } = await env(t);
  const work = c.workPackages.create(root, {
    committeeId: seed.committeeId, projectId: 'proj-a', title: '未准备工单', objective: 'x',
    allowedSourceIds: ['vault-a'],
  });
  await assert.rejects(() => c.runtime.startRun({
    actorContext: root, runRequestId: 'wp-run-2', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low',
    workId: work.workId,
  }), (e) => e.code === 'RUNTIME_WORK_LINK_FAILED');
  const workAfter = c.workPackages.get(root, { committeeId: seed.committeeId, workId: work.workId });
  assert.equal(workAfter.status, 'draft');
});

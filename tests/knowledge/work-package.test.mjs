// Knowledge WorkPackage 测试（POC-11）。
//
// [INTEGRATION]：真实 SQLite（work-package.db）+ 合成 Obsidian CLI + Fake Runtime Adapter。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openWorkStore, WORK_STATUS, WORK_TRANSITIONS, WORK_ERROR, manifestHashOf,
} from '../../src/knowledge/work/work-store.mjs';
import { createWorkService } from '../../src/knowledge/work/work-service.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

function unitSetup(t, runStatus = {}) {
  const dir = tmpDir(t, 'committee-wkp-');
  const store = openWorkStore({ file: path.join(dir, 'work.db') });
  t.after(() => { try { store.close(); } catch { /* 已关 */ } });
  const svc = createWorkService({
    store,
    getRunStatus: (runId) => (runStatus[runId] ? { runId, principalId: 'agent-principal', status: runStatus[runId] } : null),
    getMembership: ({ principalId, committeeId }) => (principalId === 'reviewer' ? { membershipId: 'm-reviewer', principal_id: principalId, committee_id: committeeId, status: 'active' } : null),
    authorizeReview: () => ({ outcome: 'allow', reasonCodes: [], mandateIds: ['mandate-review'], decisionRef: 'test-review-decision' }),
  });
  return { store, svc };
}

const SAMPLE_SOURCES = [
  { sourceId: 'obsidian-main', relativePath: '03-Projects/项目A.md', contentHash: 'h1', title: '项目A' },
];

// ===========================================================================
// 状态机
// ===========================================================================

test('WP1：创建为 draft；转移表固定', (t) => {
  const { svc } = unitSetup(t);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: '整理项目A知识', objective: '汇总',
    allowedSourceIds: ['obsidian-main'], createdBy: 'principal:u1',
  });
  assert.equal(w.status, WORK_STATUS.DRAFT);
  assert.equal(w.workId.startsWith('wkp-'), true);
  // 转移表：不允许 draft → completed / running / review_required
  for (const bad of ['completed', 'running', 'review_required', 'blocked', 'failed']) {
    assert.equal(WORK_TRANSITIONS.draft.includes(bad), false, `draft 不应直接到 ${bad}`);
  }
  assert.equal(WORK_TRANSITIONS.completed.length, 0, 'completed 是终态');
  assert.equal(WORK_TRANSITIONS.cancelled.length, 0, 'cancelled 是终态');
});

test('WP2：没有上下文清单不能 prepare', (t) => {
  const { svc } = unitSetup(t);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', allowedSourceIds: ['obsidian-main'], createdBy: 'u',
  });
  assert.throws(() => svc.prepare({ workId: w.workId }),
    (e) => e.code === WORK_ERROR.MANIFEST_REQUIRED);
});

test('WP3：设置上下文清单 → 哈希稳定且不可覆盖（只能新建）', (t) => {
  const { svc } = unitSetup(t);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't',
    allowedSourceIds: ['obsidian-main'], createdBy: 'u',
  });
  const m1 = svc.setContextManifest({ workId: w.workId, sources: SAMPLE_SOURCES });
  assert.equal(m1.manifestHash.length, 64);
  assert.equal(m1.manifestHash, manifestHashOf({
    workId: w.workId, projectId: 'p1', sources: SAMPLE_SOURCES, queries: [], createdAt: m1.createdAt,
  }));
  // 再次设置 → 生成新清单（不覆盖旧清单）
  const m2 = svc.setContextManifest({
    workId: w.workId, sources: [...SAMPLE_SOURCES, { sourceId: 'obsidian-main', relativePath: 'a.md', contentHash: 'h2' }],
  });
  assert.notEqual(m2.manifestId, m1.manifestId);
  assert.notEqual(m2.manifestHash, m1.manifestHash);
  assert.equal(svc.getContextManifest(w.workId).manifestId, m2.manifestId);
});

test('WP4：上下文清单拒绝未授权来源；只存引用不存正文', (t) => {
  const { svc } = unitSetup(t);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't',
    allowedSourceIds: ['obsidian-main'], createdBy: 'u',
  });
  assert.throws(() => svc.setContextManifest({
    workId: w.workId,
    sources: [{ sourceId: 'other-vault', relativePath: 'x.md', contentHash: 'h' }],
  }), (e) => e.code === WORK_ERROR.INVALID_INPUT);
});

test('WP5：prepare → linkRun(running) → 未终态不能 submitForReview', (t) => {
  const runStatus = { 'run-1': 'running' };
  const { svc } = unitSetup(t, runStatus);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', allowedSourceIds: ['obsidian-main'], createdBy: 'u',
  });
  svc.setContextManifest({ workId: w.workId, sources: SAMPLE_SOURCES });
  svc.prepare({ workId: w.workId });
  svc.linkRun({ workId: w.workId, runId: 'run-1' });
  assert.equal(svc.getWorkPackage(w.workId).status, WORK_STATUS.RUNNING);

  assert.throws(() => svc.submitForReview({ workId: w.workId }),
    (e) => e.code === WORK_ERROR.RUN_NOT_TERMINAL);

  runStatus['run-1'] = 'completed';
  const w2 = svc.submitForReview({ workId: w.workId });
  assert.equal(w2.status, WORK_STATUS.REVIEW_REQUIRED);
});

test('WP6：outcome_unknown 的 Run 阻止提交评审（不得当作完成）', (t) => {
  const runStatus = { 'run-u': 'outcome_unknown' };
  const { svc } = unitSetup(t, runStatus);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', allowedSourceIds: ['obsidian-main'], createdBy: 'u',
  });
  svc.setContextManifest({ workId: w.workId, sources: SAMPLE_SOURCES });
  svc.prepare({ workId: w.workId });
  svc.linkRun({ workId: w.workId, runId: 'run-u' });
  assert.throws(() => svc.submitForReview({ workId: w.workId }),
    (e) => e.code === WORK_ERROR.RUN_OUTCOME_UNKNOWN);
});

test('WP7：没有产出不能完成；有 artifact 可完成', (t) => {
  const runStatus = { 'run-1': 'completed' };
  const { svc } = unitSetup(t, runStatus);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', allowedSourceIds: ['obsidian-main'], createdBy: 'u',
  });
  svc.setContextManifest({ workId: w.workId, sources: SAMPLE_SOURCES });
  svc.prepare({ workId: w.workId });
  svc.linkRun({ workId: w.workId, runId: 'run-1' });
  svc.submitForReview({ workId: w.workId });
  assert.throws(() => svc.complete({ workId: w.workId }),
    (e) => e.code === WORK_ERROR.REVIEW_REQUIRED);

  svc.linkArtifact({ workId: w.workId, artifactId: 'art-1' });
  const review = svc.submitReview({ workId: w.workId, actorContext: { principalId: 'reviewer' } });
  const done = svc.complete({ workId: w.workId, reviewId: review.reviewId });
  assert.equal(done.status, WORK_STATUS.COMPLETED);
  // 终态不能再改
  assert.throws(() => svc.reopen({ workId: w.workId }),
    (e) => e.code === WORK_ERROR.INVALID_TRANSITION);
});

test('WP8：draft 不能直接 submitForReview；取消后的工单不能再链 Run', (t) => {
  const { svc } = unitSetup(t);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', allowedSourceIds: [], createdBy: 'u',
  });
  assert.throws(() => svc.submitForReview({ workId: w.workId }),
    (e) => e.code === WORK_ERROR.RUN_LINK_REQUIRED);
  svc.cancel({ workId: w.workId, reason: 'not needed' });
  assert.throws(() => svc.linkRun({ workId: w.workId, runId: 'r' }),
    (e) => e.code === WORK_ERROR.INVALID_TRANSITION);
});

test('WP9：blocked / failed 转移与 reopen', (t) => {
  const runStatus = { 'run-1': 'completed' };
  const { svc } = unitSetup(t, runStatus);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', allowedSourceIds: ['obsidian-main'], createdBy: 'u',
  });
  svc.setContextManifest({ workId: w.workId, sources: SAMPLE_SOURCES });
  svc.prepare({ workId: w.workId });
  svc.linkRun({ workId: w.workId, runId: 'run-1' });
  svc.markBlocked({ workId: w.workId, reason: '等待资料' });
  assert.equal(svc.getWorkPackage(w.workId).status, WORK_STATUS.BLOCKED);
  // blocked 不能直接 complete
  assert.throws(() => svc.complete({ workId: w.workId }),
    (e) => e.code === WORK_ERROR.REVIEW_REQUIRED);
  svc.markFailed({ workId: w.workId, reason: '无法继续' });
  assert.equal(svc.getWorkPackage(w.workId).status, WORK_STATUS.FAILED);
});

test('WP10：事件链完整可审计（创建/清单/链接/状态）', (t) => {
  const runStatus = { 'run-1': 'completed' };
  const { store, svc } = unitSetup(t, runStatus);
  const w = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', allowedSourceIds: ['obsidian-main'], createdBy: 'principal:u1',
  });
  svc.setContextManifest({ workId: w.workId, sources: SAMPLE_SOURCES, actorRef: 'principal:u1' });
  svc.prepare({ workId: w.workId, actorRef: 'principal:u1' });
  svc.linkRun({ workId: w.workId, runId: 'run-1', actorRef: 'principal:u1' });
  svc.submitForReview({ workId: w.workId, actorRef: 'principal:u1' });
  svc.linkProposal({ workId: w.workId, proposalId: 'prp-1', actorRef: 'principal:u1' });
  const wcReview = svc.submitReview({ workId: w.workId, actorContext: { principalId: 'reviewer' } });
  svc.complete({ workId: w.workId, reviewId: wcReview.reviewId, actorRef: 'principal:u1' });

  const types = store.listEvents().map((e) => e.eventType);
  assert.ok(types.includes('WorkPackageCreated'));
  assert.ok(types.includes('WorkContextManifestSet'));
  assert.ok(types.includes('WorkLinkAdded'));
  assert.ok(types.filter((t) => t === 'WorkPackageStatusChanged').length >= 4);
  assert.equal(store.checkIntegrity().ok, true);
});

// ===========================================================================
// 集成：经 openCommittee 门面 + 合成 CLI + Fake Runtime
// ===========================================================================

async function setupCommittee(t) {
  const dir = tmpDir(t, 'committee-wkp-int-');
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: {
      '欢迎.md': '# 欢迎\n[[项目A]]',
      '03-Projects/项目A.md': '---\ntags: [project]\n---\n# 项目A\n正文',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{
        sourceId: 'obsidian-main', vaultName: 'Demo Vault', displayName: '演示库',
        accessMode: 'agent_write',
        capabilities: { read: true, search: true, backlinks: true, create: true, append: true, update: true },
      }],
      projects: [{ projectId: 'p1', displayName: '项目一', primarySourceId: 'obsidian-main' }],
    },
  });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const membership = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId,
    membershipId: membership.membership_id,
    actions: [
      'knowledge.source.read', 'knowledge.document.read',
      'knowledge.document.create', 'knowledge.document.append',
      'knowledge.change.propose', 'knowledge.change.apply', 'knowledge.audit.read',
      'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage', 'knowledge.work.review',
      'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read',
      'runtime.run.artifact.read', 'runtime.run.events.read', 'runtime.run.inspect',
    ],
    toolIds: [],
    resourceScope: {
      resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [],
      sourceIds: ['obsidian-main'],
    },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });
  // 独立复核人：不同 principal、有效 Membership、单独 review mandate
  c.commands.registerPrincipal(root, { principalId: 'p-reviewer', kind: 'service', displayName: '独立复核人' });
  const reviewerMembership = c.commands.grantMembership(root, { principalId: 'p-reviewer', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'p-reviewer', committeeId: seed.committeeId, membershipId: reviewerMembership,
    actions: ['knowledge.work.read', 'knowledge.work.review', 'knowledge.source.read', 'knowledge.document.read'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['obsidian-main'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const reviewer = await c.authenticator.authenticate({ principalId: 'p-reviewer' });
  return { c, seed, root, reviewer, vault, fake, committeeId: seed.committeeId };
}

test('WP11：端到端闭环：上下文 → Run → 产出 → 提案 → 审批 → 完成', async (t) => {
  const { c, root, reviewer, committeeId, vault } = await setupCommittee(t);

  // 1) 创建
  const work = c.workPackages.create(root, {
    committeeId, projectId: 'p1', title: '整理项目A', objective: '汇总要点',
    allowedSourceIds: ['obsidian-main'],
  });
  assert.equal(work.status, WORK_STATUS.DRAFT);

  // 2) 从 CLI 取文档建立上下文清单
  const doc = await c.knowledgeSources.getDocument(root, {
    committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  const manifest = c.workPackages.setContext(root, {
    committeeId, workId: work.workId,
    sources: [{
      sourceId: 'obsidian-main', relativePath: doc.path,
      contentHash: doc.contentHash, title: doc.title,
    }],
    queries: ['项目'],
  });
  assert.equal(manifest.manifestHash.length, 64);
  const sourceVerification = await c.workPackages.verifySources(root, { committeeId, workId: work.workId });
  assert.equal(sourceVerification.verified, true);
  assert.equal(sourceVerification.sources[0].actualHash, doc.contentHash);

  // 3) prepare
  const ready = c.workPackages.prepare(root, { committeeId, workId: work.workId });
  assert.equal(ready.status, WORK_STATUS.READY);

  // 4) 真实 Fake Runtime 跑一个 Run
  const run = await c.runtime.startRun({
    actorContext: root, runRequestId: 'wkp-req-1', adapterId: 'fake', text: '整理项目A',
  });
  assert.equal(run.status, 'completed');

  // 5) 关联 Run → running
  const linked = c.workPackages.linkRun(root, { committeeId, workId: work.workId, runId: run.runId });
  assert.equal(linked.work.status, WORK_STATUS.RUNNING);

  // 6) Artifact
  const artifacts = c.runtime.collectArtifacts({ actorContext: root, runId: run.runId });
  c.workPackages.linkArtifact(root, {
    committeeId, workId: work.workId, artifactId: artifacts[0].artifactId,
  });

  // 7) 生成 Draft（白名单目录）
  const draft = await c.knowledgeSources.createDocument(root, {
    committeeId, sourceId: 'obsidian-main',
    path: '98-Agent-Drafts/整理项目A.md',
    content: `# 整理项目A\n\n基于 ${doc.title} 的汇总。`,
  });
  assert.equal(draft.verified, true);

  // 8) 对已有文档创建修改提案
  const proposal = await c.knowledgeSources.proposeDocumentUpdate(root, {
    committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
    content: '---\ntags: [project]\n---\n# 项目A\n正文\n\n（补充整理说明）', reason: '补充',
  });
  c.workPackages.linkProposal(root, {
    committeeId, workId: work.workId, proposalId: proposal.proposalId,
  });

  // 9) 提交评审
  const review = await c.workPackages.submitForReview(root, { committeeId, workId: work.workId });
  assert.equal(review.status, WORK_STATUS.REVIEW_REQUIRED);

  // 10) 独立复核 → 完成（此时来源内容尚未变化，证据与 Manifest 一致）
  const wrev = await c.workPackages.submitReview(reviewer, { committeeId, workId: work.workId, decision: 'approved', comment: '证据完整' });
  const done = await c.workPackages.complete(reviewer, { committeeId, workId: work.workId, reviewId: wrev.reviewId });
  assert.equal(done.status, WORK_STATUS.COMPLETED);

  // 11) 审批提案并应用（CAS + 写后校验）——完成后来源变化不影响已完成的 WorkPackage
  c.knowledgeSources.approveProposal(root, {
    committeeId, proposalId: proposal.proposalId, approvedBy: 'principal:root',
  });
  const applied = await c.knowledgeSources.applyProposal(root, {
    committeeId, proposalId: proposal.proposalId,
  });
  assert.equal(applied.verified, true);
  assert.ok(vault.files.get('03-Projects/项目A.md').includes('补充整理说明'));

  // 12) 审计：事件链包含全部关键步骤
  const events = c.__internal.workStore.listEvents().map((e) => e.eventType);
  assert.ok(events.includes('WorkPackageCreated'));
  assert.ok(events.includes('WorkContextManifestSet'));
  assert.ok(events.includes('WorkLinkAdded'));
  assert.ok(events.at(-1) === 'WorkPackageStatusChanged');
});

test('WP12：上下文里的文档被改动后，清单 Hash 与当前内容不再一致（可检测）', async (t) => {
  const { c, root, committeeId, vault } = await setupCommittee(t);
  const doc = await c.knowledgeSources.getDocument(root, {
    committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  const work = c.workPackages.create(root, {
    committeeId, projectId: 'p1', title: 't', allowedSourceIds: ['obsidian-main'],
  });
  await c.workPackages.setContext(root, {
    committeeId, workId: work.workId,
    sources: [{ sourceId: 'obsidian-main', relativePath: doc.path, contentHash: doc.contentHash }],
  });
  // 用户在外面改了这篇笔记
  vault.files.set('03-Projects/项目A.md', '用户改过的内容');
  const current = await c.knowledgeSources.getDocument(root, {
    committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  const manifest = c.workPackages.getContext(root, { committeeId, workId: work.workId });
  assert.notEqual(manifest.sources[0].contentHash, current.contentHash,
    '清单记录的是当时版本；当前内容已变 → 可据此判定「引用已过期」');
});

test('WP13：无权限主体不能创建/读取 WorkPackage', async (t) => {
  const { c, committeeId } = await setupCommittee(t);
  const outsider = await c.authenticator.authenticate({ principalId: 'nobody' });
  assert.throws(() => c.workPackages.create(outsider, {
    committeeId, projectId: 'p1', title: 'x',
  }));
});

test('WP14：未授权来源不能进上下文清单（经门面）', async (t) => {
  const { c, root, committeeId } = await setupCommittee(t);
  const work = c.workPackages.create(root, {
    committeeId, projectId: 'p1', title: 't', allowedSourceIds: ['obsidian-main'],
  });
  assert.throws(() => c.workPackages.setContext(root, {
    committeeId, workId: work.workId,
    sources: [{ sourceId: 'other-vault', relativePath: 'x.md', contentHash: 'h' }],
  }), (e) => e.code === WORK_ERROR.INVALID_INPUT);
});

test('WP15：WorkPackage 不跨项目（项目 ID 必须显式，列表可按项目过滤）', async (t) => {
  const { c, root, committeeId } = await setupCommittee(t);
  const w1 = c.workPackages.create(root, {
    committeeId, projectId: 'p1', title: 'a', allowedSourceIds: ['obsidian-main'],
  });
  const w2 = c.workPackages.create(root, {
    committeeId, projectId: 'p2', title: 'b', allowedSourceIds: ['obsidian-main'],
  });
  const list = c.workPackages.list(root, { committeeId, projectId: 'p1' });
  assert.deepEqual(list.map((w) => w.workId), [w1.workId]);
  assert.notEqual(w1.workId, w2.workId);
});

test('WP16：WorkPackage 进入统一备份（work store 已纳入）', async (t) => {
  const { c, root, committeeId } = await setupCommittee(t);
  await c.workPackages.create(root, {
    committeeId, projectId: 'p1', title: 'backup me', allowedSourceIds: ['obsidian-main'],
  });
  const backupTarget = path.join(tmpDir(t, 'committee-wkp-bk-'), 'bk');
  fs.mkdirSync(backupTarget, { recursive: true });
  const result = await c.backup.create({ targetDir: backupTarget });
  assert.ok('work' in result.manifest.stores, 'work store 应纳入统一备份');
});

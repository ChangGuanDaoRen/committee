// WorkPackage 跨 Store 一致性与对账测试（POC-11.1）。
//
// 场景来自「多个独立数据库 + 无分布式事务」的故障注入：
//   run 缺失 / 运行中 / outcome_unknown / artifact 缺 / proposal 缺 / manifest 缺 /
//   Obsidian 写入失败 / 备份与恢复
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import {
  RECONCILE_FINDING, RECONCILE_COVERAGE, createWorkReconciler,
} from '../../src/knowledge/work/work-reconciliation.mjs';
import { auditWork, runIntegrityAudit } from '../../src/backup/integrity-auditor.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

async function setup(t, { behavior = {} } = {}) {
  const dir = tmpDir(t, 'committee-xs-');
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: {
      '03-Projects/项目A.md': '---\ntags: [project]\n---\n# 项目A\n正文',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault], behavior });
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
      'knowledge.source.read', 'knowledge.document.read', 'knowledge.document.create',
      'knowledge.change.propose', 'knowledge.change.apply', 'knowledge.audit.read',
      'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
      'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read',
      'runtime.run.artifact.read', 'runtime.run.inspect',
    ],
    toolIds: [],
    resourceScope: {
      resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'],
      resourceIds: [], dataDomains: [], sourceIds: ['obsidian-main'],
    },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });
  return { c, seed, root, vault, fake, committeeId: seed.committeeId };
}

/** 建一个 running 的工单 + 一个 Run。 */
async function makeRunningWork(env, title = 'w') {
  const work = env.c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'p1', title,
    allowedSourceIds: ['obsidian-main'],
  });
  env.c.workPackages.setContext(env.root, {
    committeeId: env.committeeId, workId: work.workId,
    sources: [{ sourceId: 'obsidian-main', relativePath: '03-Projects/项目A.md', contentHash: crypto.createHash('sha256').update('---\ntags: [project]\n---\n# 项目A\n正文', 'utf8').digest('hex') }],
  });
  env.c.workPackages.prepare(env.root, { committeeId: env.committeeId, workId: work.workId });
  const run = await env.c.runtime.startRun({
    actorContext: env.root, runRequestId: `req-${title}`, adapterId: 'fake', text: title,
  });
  env.c.workPackages.linkRun(env.root, {
    committeeId: env.committeeId, workId: work.workId, runId: run.runId,
  });
  return { work, run };
}

test('XS1：Run 为 outcome_unknown 时对账标记人工复核，并阻止提交评审', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs1');
  // 模拟：Run 因派发不确定被标 outcome_unknown
  env.c.__internal.runStore.appendEvents([
    { runId: undefined, eventType: 'RunOutcomeUnknown', payload: { reason: 'simulated' } },
  ].map((e) => ({ ...e, runId: env.c.workPackages.links(env.root, {
    committeeId: env.committeeId, workId: work.workId,
  })[0].refId })));

  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.RUN_OUTCOME_UNKNOWN));
  assert.equal(report.ok, false);
  await assert.rejects(async () => env.c.workPackages.submitForReview(env.root, {
    committeeId: env.committeeId, workId: work.workId,
  }), (e) => e.code === 'WORK_RUN_OUTCOME_UNKNOWN');
});

test('XS2：引用了不存在的 Run 时对账报 RUN_MISSING，审计报 WORK_RUN_LINK_MISSING', async (t) => {
  const env = await setup(t);
  const work = env.c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'p1', title: 'xs2',
    allowedSourceIds: ['obsidian-main'],
  });
  env.c.workPackages.setContext(env.root, {
    committeeId: env.committeeId, workId: work.workId,
    sources: [{ sourceId: 'obsidian-main', relativePath: '03-Projects/项目A.md', contentHash: 'h1' }],
  });
  env.c.workPackages.prepare(env.root, { committeeId: env.committeeId, workId: work.workId });
  env.c.workPackages.linkRun(env.root, {
    committeeId: env.committeeId, workId: work.workId, runId: 'run-ghost',
  });

  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  const f = report.findings.find((x) => x.code === RECONCILE_FINDING.RUN_MISSING);
  assert.ok(f);
  assert.equal(f.requiresManualReview, true);

  const findings = auditWork({
    workStore: env.c.__internal.workStore,
    runStore: env.c.__internal.runStore,
    knowledgeStore: env.c.__internal.knowledgeStore,
  });
  assert.ok(findings.some((x) => x.code === 'WORK_RUN_LINK_MISSING'));
});

test('XS3：已完成工单仍有活跃 Run → 对账与审计都报错', async (t) => {
  const env = await setup(t);
  const { work, run } = await makeRunningWork(env, 'xs3');
  // 人为制造跨库不一致：Run 改回 running、工单直接置为 completed
  // （模拟旧版本数据或被外部篡改；正常路径下状态机不允许）
  env.c.__internal.runStore.__rawDatabaseForTests.run(
    "UPDATE run_projection SET status = 'running' WHERE run_id = ?", run.runId,
  );
  env.c.__internal.workStore.__rawDatabaseForTests.run(
    "UPDATE work_package SET status = 'completed' WHERE work_id = ?", work.workId,
  );

  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.COMPLETED_WITH_ACTIVE_RUN),
    JSON.stringify(report.findings.map((f) => f.code)));

  const findings = auditWork({
    workStore: env.c.__internal.workStore,
    runStore: env.c.__internal.runStore,
    knowledgeStore: env.c.__internal.knowledgeStore,
  });
  assert.ok(findings.some((f) => f.code === 'WORK_RUN_NOT_TERMINAL'));
});

test('XS4：Artifact / Proposal 链接指向不存在的对象 → 对账报告', async (t) => {
  const env = await setup(t);
  const work = env.c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'p1', title: 'xs4',
    allowedSourceIds: ['obsidian-main'],
  });
  env.c.workPackages.linkArtifact(env.root, {
    committeeId: env.committeeId, workId: work.workId, artifactId: 'art-ghost',
  });
  env.c.workPackages.linkProposal(env.root, {
    committeeId: env.committeeId, workId: work.workId, proposalId: 'prp-ghost',
  });

  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.ARTIFACT_MISSING));
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.PROPOSAL_MISSING));
});

test('XS5：所有 Run 终态但工单仍 running → 对账给出可推进建议（不自动改状态）', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs5');
  const before = env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId });

  const result = env.c.workPackages.reconcile(env.root, { committeeId: env.committeeId });
  assert.deepEqual(result.readyForReview, [work.workId]);
  assert.equal(result.recorded, true);

  const after = env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(after.status, before.status, '对账不得自动改工单状态');
  // 事件被记录
  const events = env.c.__internal.workStore.listEvents().map((e) => e.eventType);
  assert.ok(events.includes('WorkReconciliationObserved'));
});

test('XS6：上下文清单记录丢失 → 对账报 MANIFEST_MISSING', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs6');
  env.c.__internal.workStore.__rawDatabaseForTests.run(
    'DELETE FROM work_context_manifest WHERE work_id = ?', work.workId,
  );
  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.MANIFEST_MISSING));
});

test('XS7：Obsidian 写入失败 → 提案 failed、工单不自动完成、对账无假成功', async (t) => {
  const env = await setup(t, { behavior: { nonzero: true, nonzeroCommand: 'create' } });
  const { work } = await makeRunningWork(env, 'xs7');
  const proposal = await env.c.knowledgeSources.proposeDocumentUpdate(env.root, {
    committeeId: env.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
    content: '# 新内容', reason: '测试写入失败',
  });
  env.c.workPackages.linkProposal(env.root, {
    committeeId: env.committeeId, workId: work.workId, proposalId: proposal.proposalId,
  });
  env.c.knowledgeSources.approveProposal(env.root, {
    committeeId: env.committeeId, proposalId: proposal.proposalId, approvedBy: 'principal:root',
  });
  await assert.rejects(() => env.c.knowledgeSources.applyProposal(env.root, {
    committeeId: env.committeeId, proposalId: proposal.proposalId,
  }));

  const p = env.c.knowledgeSources.getProposal(env.root, {
    committeeId: env.committeeId, proposalId: proposal.proposalId,
  });
  assert.equal(p.status, 'failed', '写入失败应标记 failed（不重试）');
  const w = env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(w.status, 'running', '工单不得因写入失败被自动标成完成');
});

test('XS8：统一备份覆盖 work store；Restore Staging 后引用仍可对账', async (t) => {
  const env = await setup(t);
  await makeRunningWork(env, 'xs8');
  const backupDir = path.join(tmpDir(t, 'committee-xs-bk-'), 'bk');
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = await env.c.backup.create({ targetDir: backupDir });
  assert.ok('work' in backup.manifest.stores);

  const staging = path.join(tmpDir(t, 'committee-xs-st-'), 'st');
  const restored = await env.c.backup.restoreStaging({ backupRoot: backup.root, stagingDir: staging });
  assert.equal(restored.hmacVerified, true);
  assert.ok(restored.schemaChecks.some(
    (x) => (x.store === 'work' || String(x.name).includes('work')) && x.match === true,
  ), 'restore staging 应校验 work 库 schema');
});

test('XS9：完整性审计把 work 域纳入 findings（不一致时 ok=false）', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs9');
  // 健康时不报错
  assert.equal(env.c.__internal.integrityAudit().ok, true);

  // 制造一个指向不存在 Run 的链接
  env.c.__internal.workStore.addLink({ workId: work.workId, linkType: 'run', refId: 'run-ghost-2' });
  const audit = env.c.__internal.integrityAudit();
  assert.equal(audit.ok, false);
  assert.ok(audit.domains.work >= 1);
  assert.ok(audit.findings.some((f) => f.domain === 'work' && f.code === 'WORK_RUN_LINK_MISSING'));
});

test('XS10：进程在跨 Store 更新之间崩溃（run 已建、链接未建）→ 对账不误报为错误', async (t) => {
  const env = await setup(t);
  const work = env.c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'p1', title: 'xs10',
    allowedSourceIds: ['obsidian-main'],
  });
  env.c.workPackages.setContext(env.root, {
    committeeId: env.committeeId, workId: work.workId,
    sources: [{ sourceId: 'obsidian-main', relativePath: '03-Projects/项目A.md', contentHash: 'h1' }],
  });
  env.c.workPackages.prepare(env.root, { committeeId: env.committeeId, workId: work.workId });
  // Run 建了但链接没建（模拟崩溃在两步之间）
  await env.c.runtime.startRun({
    actorContext: env.root, runRequestId: 'req-xs10', adapterId: 'fake', text: 'xs10',
  });
  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.equal(report.errorCount, 0, '未链接的 Run 不是工单的错误，只是没有推进');
  // 工单仍停在 ready，可以重新 linkRun
  assert.equal(env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId }).status, 'ready');
  const audit = runIntegrityAudit({
    store: env.c.__internal.store, runStore: env.c.__internal.runStore,
    knowledgeStore: env.c.__internal.knowledgeStore, workStore: env.c.__internal.workStore,
  });
  assert.equal(audit.ok, true);
});

// ===========================================================================
// POC-11.2：Fail-Closed 对账覆盖度
// ===========================================================================

test('XS11：缺少 runStore 时不得报告正常（coverage=partial, ok=false）', async (t) => {
  const env = await setup(t);
  await makeRunningWork(env, 'xs11');
  const reconciler = createWorkReconciler({
    workStore: env.c.__internal.workStore,
    runStore: null,
    knowledgeStore: env.c.__internal.knowledgeStore,
  });
  const report = reconciler.scan();
  assert.equal(report.coverage.overall, RECONCILE_COVERAGE.PARTIAL);
  assert.equal(report.ok, false);
  assert.equal(report.verificationUnavailable, true);
  assert.equal(report.coverage.checks.runReferences.status, 'unavailable');
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.VERIFICATION_UNAVAILABLE));
});

test('XS12：artifactLookup 抛异常 → check failed，不报正常', async (t) => {
  const env = await setup(t);
  const work = env.c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'p1', title: 'xs12',
    allowedSourceIds: ['obsidian-main'],
  });
  env.c.workPackages.linkArtifact(env.root, {
    committeeId: env.committeeId, workId: work.workId, artifactId: 'art-x',
  });
  const reconciler = createWorkReconciler({
    workStore: env.c.__internal.workStore,
    runStore: env.c.__internal.runStore,
    knowledgeStore: env.c.__internal.knowledgeStore,
    artifactLookup: () => { throw new Error('lookup down'); },
  });
  const report = reconciler.scan();
  assert.equal(report.coverage.checks.artifactReferences.status, 'failed');
  assert.equal(report.coverage.overall, RECONCILE_COVERAGE.PARTIAL);
  assert.equal(report.ok, false);
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.CHECK_FAILED));
});

test('XS13：runStore.getRun 抛异常 → check failed，ok=false', async (t) => {
  const env = await setup(t);
  await makeRunningWork(env, 'xs13');
  const brokenRunStore = { getRun() { throw new Error('database is closed'); }, listArtifacts: () => [] };
  const reconciler = createWorkReconciler({
    workStore: env.c.__internal.workStore,
    runStore: brokenRunStore,
    knowledgeStore: env.c.__internal.knowledgeStore,
  });
  const report = reconciler.scan();
  assert.equal(report.coverage.checks.runReferences.status, 'failed');
  assert.equal(report.ok, false);
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.CHECK_FAILED));
});

test('XS14：对账事件写入失败 → recorded=false，不声称已记录', async (t) => {
  const env = await setup(t);
  await makeRunningWork(env, 'xs14');
  const store = env.c.__internal.workStore;
  const failingStore = {
    listWorks: (...a) => store.listWorks(...a),
    listLinks: (...a) => store.listLinks(...a),
    getManifest: (...a) => store.getManifest(...a),
    appendEvent: () => { throw new Error('disk full'); },
  };
  const reconciler = createWorkReconciler({
    workStore: failingStore,
    runStore: env.c.__internal.runStore,
    knowledgeStore: env.c.__internal.knowledgeStore,
  });
  const result = reconciler.reconcile({ actorRef: 'principal:root' });
  assert.equal(result.recorded, false);
  assert.match(result.recordError, /disk full/);
});

test('XS15：重复对账 → 两条事件，工单状态不变', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs15');
  const before = env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId });
  env.c.workPackages.reconcile(env.root, { committeeId: env.committeeId });
  env.c.workPackages.reconcile(env.root, { committeeId: env.committeeId });
  const events = env.c.__internal.workStore.listEvents().filter((e) => e.eventType === 'WorkReconciliationObserved');
  assert.equal(events.length, 2);
  const after = env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(after.status, before.status);
});

test('XS16：同一工单多 Run（一终态一活跃）→ 不给 ready_for_review', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs16');
  const run2 = await env.c.runtime.startRun({
    actorContext: env.root, runRequestId: 'req-xs16b', adapterId: 'fake', text: 'xs16b',
  });
  env.c.workPackages.linkRun(env.root, {
    committeeId: env.committeeId, workId: work.workId, runId: run2.runId,
  });
  // 人为让第二个 Run 处于活跃状态（模拟长任务）
  env.c.__internal.runStore.__rawDatabaseForTests.run(
    "UPDATE run_projection SET status = 'running', started_at = ? WHERE run_id = ?",
    new Date().toISOString(), run2.runId,
  );
  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(!report.findings.some((f) => f.code === RECONCILE_FINDING.READY_FOR_REVIEW));
  assert.equal(report.coverage.overall, RECONCILE_COVERAGE.COMPLETE);
});

test('XS17：Run 终态但 Artifact 未落库 → 报告 artifact_reference_missing', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs17');
  env.c.workPackages.linkArtifact(env.root, {
    committeeId: env.committeeId, workId: work.workId, artifactId: 'art-not-yet',
  });
  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  const finding = report.findings.find((f) => f.code === RECONCILE_FINDING.ARTIFACT_MISSING);
  assert.ok(finding);
  assert.equal(finding.requiresManualReview, true);
});

test('XS18：Manifest 内容 Hash 被篡改 → 报告 hash mismatch', async (t) => {
  const env = await setup(t);
  const { work } = await makeRunningWork(env, 'xs18');
  const raw = env.c.__internal.workStore.__rawDatabaseForTests;
  const row = raw.get('SELECT manifest_id, payload_json FROM work_context_manifest WHERE work_id = ?', work.workId);
  const payload = JSON.parse(row.payload_json);
  payload.queries = ['tampered'];
  raw.run('UPDATE work_context_manifest SET payload_json = ? WHERE manifest_id = ?', JSON.stringify(payload), row.manifest_id);
  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.MANIFEST_HASH_MISMATCH));
});

test('XS19：恢复后 Run 投影缺失 → RUN_MISSING 且 integrity 一致', async (t) => {
  const env = await setup(t);
  const { work, run } = await makeRunningWork(env, 'xs19');
  env.c.__internal.runStore.__rawDatabaseForTests.run('DELETE FROM run_projection WHERE run_id = ?', run.runId);
  const report = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(report.findings.some((f) => f.code === RECONCILE_FINDING.RUN_MISSING));
  const findings = auditWork({
    workStore: env.c.__internal.workStore,
    runStore: env.c.__internal.runStore,
    knowledgeStore: env.c.__internal.knowledgeStore,
  });
  assert.ok(findings.some((f) => f.code === 'WORK_RUN_LINK_MISSING'));
});

test('XS20：Integrity Auditor 缺少依赖时报告 WORK_AUDIT_INCOMPLETE（不静默跳过）', async (t) => {
  const env = await setup(t);
  await makeRunningWork(env, 'xs20');
  const findings = auditWork({
    workStore: env.c.__internal.workStore,
    runStore: null,
    knowledgeStore: env.c.__internal.knowledgeStore,
  });
  assert.ok(findings.some((f) => f.code === 'WORK_AUDIT_INCOMPLETE'));
});

test('XS21：显式超时阈值可测试；未传阈值时不产生超时判断', async (t) => {
  const env = await setup(t);
  const { run } = await makeRunningWork(env, 'xs21');
  const started = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  env.c.__internal.runStore.__rawDatabaseForTests.run(
    "UPDATE run_projection SET status = 'running', started_at = ? WHERE run_id = ?", started, run.runId,
  );
  const fixedNow = Date.now();
  const withThreshold = createWorkReconciler({
    workStore: env.c.__internal.workStore,
    runStore: env.c.__internal.runStore,
    knowledgeStore: env.c.__internal.knowledgeStore,
    staleAfterMs: 60 * 1000,
    now: () => fixedNow,
  }).scan();
  assert.ok(withThreshold.findings.some((f) => f.code === RECONCILE_FINDING.RUN_EXCEEDED_DEADLINE));

  const withoutThreshold = env.c.workPackages.reconcileScan(env.root, { committeeId: env.committeeId });
  assert.ok(!withoutThreshold.findings.some((f) => f.code === RECONCILE_FINDING.RUN_EXCEEDED_DEADLINE));
});

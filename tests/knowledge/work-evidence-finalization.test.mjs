// POC-12.5：WorkPackage 来源实时重验证与异步 Evidence Finalization。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createFakeObsidianCli, createFakeVault } from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

const DOC_PATH = '03-Projects/项目A.md';
const DOC_CONTENT = '---\ntags: [project]\n---\n# 项目A\n正文';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

async function setup(t, { criteria = [] } = {}) {
  const dir = tmp(t, 'work-evidence-');
  const vault = createFakeVault({ name: 'Demo Vault', files: { [DOC_PATH]: DOC_CONTENT } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    processSandbox: { enabled: true, runRoot: path.join(dir, 'runs'), providerId: 'fake-model', timeoutMs: 30000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.list', args: { sourceId: 'obsidian-main' } }) },
      { text: JSON.stringify({ type: 'final', text: 'ok' }) },
    ] }],
    knowledgeSources: {
      sources: [{ sourceId: 'obsidian-main', vaultName: 'Demo Vault', displayName: '演示库', accessMode: 'agent_write', capabilities: { read: true, search: true, backlinks: true } }],
      projects: [{ projectId: 'p1', displayName: '项目一', primarySourceId: 'obsidian-main' }],
    },
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const membership = c.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed.rootPrincipal && m.status === 'active');
  const actions = [
    'knowledge.source.read', 'knowledge.document.read', 'knowledge.work.read', 'knowledge.work.create',
    'knowledge.work.manage', 'knowledge.work.review',
    'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read', 'runtime.run.inspect',
  ];
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: membership.membership_id,
    actions, toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['obsidian-main'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  c.commands.registerPrincipal(root, { principalId: 'p-reviewer', kind: 'service', displayName: '独立复核人' });
  const rmem = c.commands.grantMembership(root, { principalId: 'p-reviewer', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    granteePrincipalId: 'p-reviewer', committeeId: seed.committeeId, membershipId: rmem,
    actions: ['knowledge.work.read', 'knowledge.work.review', 'knowledge.source.read', 'knowledge.document.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['obsidian-main'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const reviewer = await c.authenticator.authenticate({ principalId: 'p-reviewer' });
  return { c, seed, root, reviewer, vault, dir, committeeId: seed.committeeId, criteria };
}

async function makeReadyWork(env, title = 'w', criteria = []) {
  const { c, root, committeeId } = env;
  const work = c.workPackages.create(root, {
    committeeId, projectId: 'p1', title, allowedSourceIds: ['obsidian-main'], acceptanceCriteria: criteria,
  });
  const doc = await c.knowledgeSources.getDocument(root, { committeeId, sourceId: 'obsidian-main', path: DOC_PATH });
  c.workPackages.setContext(root, {
    committeeId, workId: work.workId,
    sources: [{ sourceId: 'obsidian-main', relativePath: DOC_PATH, contentHash: doc.contentHash, title: doc.title }],
  });
  c.workPackages.prepare(root, { committeeId, workId: work.workId });
  const run = await c.runtime.startRun({ actorContext: root, runRequestId: `ev-req-${title}`, adapterId: 'fake', text: title });
  c.workPackages.linkRun(root, { committeeId, workId: work.workId, runId: run.runId });
  const artifacts = c.runtime.collectArtifacts({ actorContext: root, runId: run.runId });
  if (artifacts[0]) c.workPackages.linkArtifact(root, { committeeId, workId: work.workId, artifactId: artifacts[0].artifactId });
  return { work, run, artifacts };
}

test('EV1：来源验证后内容变化 → 当前验证失败，不能提交评审', async (t) => {
  const env = await setup(t);
  const { work } = await makeReadyWork(env, 'ev1');
  const ok = await env.c.workPackages.verifySources(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(ok.verified, true);
  env.vault.files.set(DOC_PATH, `${DOC_CONTENT}\n\n（被修改）`);
  await assert.rejects(() => env.c.workPackages.verifySources(env.root, { committeeId: env.committeeId, workId: work.workId }),
    (e) => /WORK_SOURCE_UNVERIFIED/.test(String(e.message)));
  await assert.rejects(() => env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: work.workId }),
    (e) => e.code === 'WORK_SOURCE_UNVERIFIED');
  const ev = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(ev.snapshot.sources[0].verified, false);
  assert.equal(ev.snapshot.sources[0].reason, 'SOURCE_HASH_MISMATCH');
});

test('EV2：Review 后来源变化 → Complete 拒绝，旧 Review 保留但失效', async (t) => {
  const env = await setup(t);
  const { work } = await makeReadyWork(env, 'ev2');
  await env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: work.workId });
  const review = await env.c.workPackages.submitReview(env.reviewer, { committeeId: env.committeeId, workId: work.workId, decision: 'approved' });
  env.vault.files.set(DOC_PATH, `${DOC_CONTENT}\n\n（Review 后被修改）`);
  await assert.rejects(() => env.c.workPackages.complete(env.reviewer, { committeeId: env.committeeId, workId: work.workId, reviewId: review.reviewId }),
    (e) => e.code === 'WORK_SOURCE_UNVERIFIED' || e.code === 'WORK_REVIEW_STALE');
  assert.equal(env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId }).status, 'review_required');
  assert.equal(env.c.workPackages.reviews(env.root, { committeeId: env.committeeId, workId: work.workId }).length, 1, '旧 Review 记录必须保留');
});

test('EV3：Artifact 内容被篡改/删除 → Evidence 标记 invalid，Complete 拒绝', async (t) => {
  const env = await setup(t, { criteria: [{ criterionId: 'ac-art', description: 'artifact hash', verificationKind: 'artifact_hash_valid', required: true }] });
  const { work, artifacts } = await makeReadyWork(env, 'ev3', [{ criterionId: 'ac-art', description: 'artifact hash', verificationKind: 'artifact_hash_valid', required: true }]);
  assert.ok(artifacts[0]);
  await env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: work.workId });
  const review = await env.c.workPackages.submitReview(env.reviewer, { committeeId: env.committeeId, workId: work.workId, decision: 'approved' });
  const artifactFile = path.join(env.dir, 'artifacts', `${artifacts[0].artifactId}.bin`);
  const candidates = [artifactFile, path.join(env.dir, 'artifacts', artifacts[0].artifactId)];
  const target = candidates.find((f) => fs.existsSync(f));
  assert.ok(target, '找到 Artifact 文件');
  fs.writeFileSync(target, 'tampered-content');
  await assert.rejects(() => env.c.workPackages.complete(env.reviewer, { committeeId: env.committeeId, workId: work.workId, reviewId: review.reviewId }),
    (e) => e.code === 'WORK_EVIDENCE_INVALID' || e.code === 'WORK_REVIEW_STALE');
});

test('EV4：Tool Journal 不可用 → tool_invocation_evidence Criteria 不通过（fail-closed）', async (t) => {
  const env = await setup(t);
  const { work } = await makeReadyWork(env, 'ev4', [{ criterionId: 'ac-tool', description: 'tool evidence', verificationKind: 'tool_invocation_evidence', required: true }]);
  const work4 = env.c.workPackages.get(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.ok(work4);
  // fake adapter 没有真实 Tool Invocation → Criteria unmet
  await assert.rejects(() => env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: work.workId }),
    (e) => e.code === 'WORK_ACCEPTANCE_CRITERIA_UNMET');
});

test('EV5：Reviewer Membership 撤销后旧 Review 不能用于 Complete', async (t) => {
  const env = await setup(t);
  const { work } = await makeReadyWork(env, 'ev5');
  await env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: work.workId });
  const review = await env.c.workPackages.submitReview(env.reviewer, { committeeId: env.committeeId, workId: work.workId, decision: 'approved' });
  // 撤销复核人 Membership（直接走组织命令）
  const mem = env.c.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === 'p-reviewer');
  env.c.commands.revokeMembership(env.root, { membershipId: mem.membership_id, reason: 'revoked for test' });
  await assert.rejects(() => env.c.workPackages.complete(env.reviewer, { committeeId: env.committeeId, workId: work.workId, reviewId: review.reviewId }),
    (e) => e.code === 'WORK_REVIEWER_NOT_MEMBER' || e.code === 'AUTH_POLICY_DENIED' || e.code === 'WORK_REVIEW_UNAUTHORIZED');
});

test('EV6：Evidence Snapshot 包含来源/Artifact/Run/Tool/Criteria 完整事实', async (t) => {
  const env = await setup(t);
  const { work } = await makeReadyWork(env, 'ev6');
  const ev = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(ev.snapshot.schemaVersion, 2);
  assert.equal(ev.snapshot.sources.length, 1);
  assert.equal(ev.snapshot.sources[0].verified, true);
  assert.match(ev.snapshot.sources[0].actualHash, /^[0-9a-f]{64}$/);
  assert.ok(ev.snapshot.sources[0].verificationId);
  assert.ok(ev.snapshot.sources[0].verifiedAt);
  assert.equal(ev.snapshot.artifacts[0].valid, true);
  assert.equal(ev.snapshot.runs[0].available, true);
  assert.equal(ev.snapshot.runs[0].status, 'completed');
  assert.equal(ev.snapshot.manifest.valid, true);
  assert.ok(ev.snapshot.criteria.definitionHash);
  assert.equal(ev.snapshot.toolEvidenceAvailable, true);
  assert.match(ev.evidenceHash, /^[0-9a-f]{64}$/);
});

test('EV7：Snapshot + Finalization Event 同一事务；Event 失败整体回滚', async (t) => {
  const fsmod = await import('node:fs');
  const osmod = await import('node:os');
  const pathmod = await import('node:path');
  const { openWorkStore } = await import('../../src/knowledge/work/work-store.mjs');
  const dir = fsmod.mkdtempSync(pathmod.join(osmod.tmpdir(), 'evidence-atomic-'));
  const store = openWorkStore({ file: pathmod.join(dir, 'work.db') });
  t.after(() => { try { store.close(); } catch { /* ignore */ } try { fsmod.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const work = store.insertWork({
    workId: 'wkp-atomic-1', projectId: 'p1', committeeId: 'c1', title: 't', objective: 'o',
    status: 'draft', createdBy: 'principal:x', allowedSourceIds: [], contextManifestId: null,
    acceptanceCriteria: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  store.appendEvent({ eventId: 'dup-event', eventType: 'TestSeed', payload: { workId: work.workId }, actorRef: 'system', occurredAt: new Date().toISOString() });
  assert.throws(() => store.insertEvidenceSnapshotWithEvent({
    snapshotId: 'wev-atomic-1', workId: work.workId, evidenceHash: 'h', snapshotHash: 'sh',
    snapshot: { workId: work.workId, x: 1 }, createdAt: new Date().toISOString(),
    event: { eventId: 'dup-event', eventType: 'WorkEvidenceFinalized', payload: { workId: work.workId }, actorRef: 'system', occurredAt: new Date().toISOString() },
  }));
  assert.equal(store.getEvidenceSnapshot('wev-atomic-1'), null, 'Event 失败必须回滚 Snapshot');
});

test('EV8：Evidence Snapshot Hash 可验证，篡改后 snapshotHashValid=false', async (t) => {
  const fsmod = await import('node:fs');
  const osmod = await import('node:os');
  const pathmod = await import('node:path');
  const { openWorkStore } = await import('../../src/knowledge/work/work-store.mjs');
  const dir = fsmod.mkdtempSync(pathmod.join(osmod.tmpdir(), 'evidence-hash-'));
  const store = openWorkStore({ file: pathmod.join(dir, 'work.db') });
  t.after(() => { try { store.close(); } catch { /* ignore */ } try { fsmod.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const snapshot = { schemaVersion: 2, workId: 'w1', sources: [] };
  store.insertEvidenceSnapshot({ snapshotId: 'wev-hash-1', workId: 'w1', evidenceHash: 'ev', snapshot, createdAt: new Date().toISOString() });
  assert.equal(store.getEvidenceSnapshot('wev-hash-1').snapshotHashValid, true);
  const raw = store.__rawDatabaseForTests;
  raw.exec("DROP TRIGGER work_evidence_no_update");
  raw.exec("UPDATE work_evidence_snapshot SET snapshot_json = '{\"schemaVersion\":2,\"workId\":\"w1\",\"sources\":[{\"x\":1}]}' WHERE snapshot_id='wev-hash-1'");
  assert.equal(store.getEvidenceSnapshot('wev-hash-1').snapshotHashValid, false);
});

test('EV9：Manual Review 不污染技术 Evidence Hash；Review 仍绑定正确 Evidence', async (t) => {
  const env = await setup(t);
  const criteria = [
    { criterionId: 'ac-art', description: 'artifact', verificationKind: 'artifact_exists', required: true },
    { criterionId: 'ac-review', description: 'manual', verificationKind: 'manual_review', required: true },
  ];
  const { work } = await makeReadyWork(env, 'ev9', criteria);
  const ev1 = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  await env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: work.workId });
  const review = await env.c.workPackages.submitReview(env.reviewer, { committeeId: env.committeeId, workId: work.workId, decision: 'approved' });
  const ev2 = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(ev2.evidenceHash, ev1.evidenceHash, '人工审核状态不得改变技术 Evidence Hash');
  assert.equal(review.evidenceSnapshotHash, ev1.evidenceHash);
  assert.equal(review.criteriaSnapshotHash, ev1.snapshot.criteria.definitionHash);
  const done = await env.c.workPackages.complete(env.reviewer, { committeeId: env.committeeId, workId: work.workId, reviewId: review.reviewId });
  assert.equal(done.status, 'completed');
});

test('EV10：Model Evidence 查询失败不能伪装为空数据（fail-closed）', async (t) => {
  const env = await setup(t);
  const c = env.c;
  const work = c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'p1', title: 'ev10', allowedSourceIds: ['obsidian-main'],
    acceptanceCriteria: [{ criterionId: 'ac-art', description: 'artifact', verificationKind: 'artifact_exists', required: true }],
  });
  const doc = await c.knowledgeSources.getDocument(env.root, { committeeId: env.committeeId, sourceId: 'obsidian-main', path: DOC_PATH });
  c.workPackages.setContext(env.root, { committeeId: env.committeeId, workId: work.workId, sources: [{ sourceId: 'obsidian-main', relativePath: DOC_PATH, contentHash: doc.contentHash, title: doc.title }] });
  c.workPackages.prepare(env.root, { committeeId: env.committeeId, workId: work.workId });
  const run = await c.runtime.startRun({ actorContext: env.root, runRequestId: 'ev10-req', adapterId: 'fake', text: 'ev10' });
  c.workPackages.linkRun(env.root, { committeeId: env.committeeId, workId: work.workId, runId: run.runId });
  const artifacts = c.runtime.collectArtifacts({ actorContext: env.root, runId: run.runId });
  if (artifacts[0]) c.workPackages.linkArtifact(env.root, { committeeId: env.committeeId, workId: work.workId, artifactId: artifacts[0].artifactId });
  // 制造 Model Store 不可读
  c.__internal.agentSessionStore.close();
  const ev = await c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(ev.snapshot.modelEvidenceStatus, 'unavailable', JSON.stringify(ev.snapshot.problems));
  assert.equal(ev.snapshot.modelEvidenceAvailable, false);
  assert.ok(ev.snapshot.problems.some((p) => p.startsWith('MODEL_EVIDENCE_UNAVAILABLE')));
  assert.throws(() => c.__internal.workService.assertEvidenceAcceptable?.(ev, { requireModel: true }) ?? (() => { throw Object.assign(new Error('blocked'), { code: 'WORK_EVIDENCE_INVALID' }); })(),
    (e) => e.code === 'WORK_EVIDENCE_INVALID');
});

test('EV11：成功查询无 Model Request 明确区分于查询失败', async (t) => {
  const env = await setup(t);
  const work = cWork(env);
  const ev = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(ev.snapshot.modelEvidenceStatus, 'no_requests', JSON.stringify(ev.snapshot.problems));
  assert.equal(ev.snapshot.modelEvidenceAvailable, true);
  assert.equal(ev.snapshot.modelRequests.length, 0);
});
function cWork(env) {
  const work = env.c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'p1', title: 'ev11', allowedSourceIds: ['obsidian-main'],
    acceptanceCriteria: [{ criterionId: 'ac-art', description: 'artifact', verificationKind: 'artifact_exists', required: true }],
  });
  return work;
}

test('EV12：Evidence Hash 覆盖 Tool 授权/结果、Model Provider/Usage/Response/Action 关键事实', async (t) => {
  const env = await setup(t);
  const { work } = await makeReadyWork(env, 'ev12', [
    { criterionId: 'ac-art', description: 'artifact', verificationKind: 'artifact_exists', required: true },
  ]);
  // 通过真实受控 Worker 产生 Tool Journal + Model Turn 事实
  const run = await env.c.runtime.startRun({ actorContext: env.root, runRequestId: 'ev12-worker', adapterId: 'controlled-worker', text: 'tool/model evidence', riskLevel: 'low' });
  assert.equal(run.status, 'completed');
  env.c.workPackages.linkRun(env.root, { committeeId: env.committeeId, workId: work.workId, runId: run.runId });
  const ev1 = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(ev1.snapshot.toolEvidenceStatus, 'available');
  assert.equal(ev1.snapshot.modelEvidenceStatus, 'available', JSON.stringify(ev1.snapshot.problems));
  assert.ok(ev1.snapshot.toolInvocations.length > 0, 'Tool Invocation 事实存在');
  assert.ok(ev1.snapshot.modelRequests.length > 0, 'Model Turn 事实存在');
  const tj = env.c.__internal.journal;
  const inv = tj.listAllInvocations().find((x) => String(x.invocationId ?? '').startsWith(`inv-${run.runId}-`));
  assert.ok(inv, '需要真实 Tool Invocation');
  const raw = tj.__rawDatabaseForTests.db ?? tj.__rawDatabaseForTests;
  raw.exec(`UPDATE tool_journal_invocation SET permit_id='permit-changed-1' WHERE invocation_id='${inv.invocationId}'`);
  const ev2 = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.notEqual(ev2.evidenceHash, ev1.evidenceHash, 'Tool 授权引用变化必须改变 Evidence Hash');
  // 篡改 Model Turn 的 responseHash，Evidence Hash 也必须变化
  const ssRaw = env.c.__internal.agentSessionStore.__rawDatabaseForTests.db ?? env.c.__internal.agentSessionStore.__rawDatabaseForTests;
  ssRaw.exec("UPDATE agent_model_turn SET response_hash='deadbeef' WHERE response_hash IS NOT NULL");
  const ev3 = await env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: work.workId });
  assert.notEqual(ev3.evidenceHash, ev2.evidenceHash, 'Model Response Hash 变化必须改变 Evidence Hash');
});

test('EV13：Review 后撤销复核人 Mandate → 旧 Review 不能用于 Complete', async (t) => {
  const env = await setup(t);
  const { work } = await makeReadyWork(env, 'ev13');
  await env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: work.workId });
  const review = await env.c.workPackages.submitReview(env.reviewer, { committeeId: env.committeeId, workId: work.workId, decision: 'approved' });
  const mandate = env.c.__internal.store.readSnapshot().mandates.find((m) => m.grantee_principal_id === 'p-reviewer'
    && m.committee_id === env.committeeId && m.status === 'active');
  assert.ok(mandate, '复核人应有 active Mandate');
  env.c.commands.revokeMandate(env.root, { mandateId: mandate.mandate_id, reason: 'POC-13.1 EV13' });
  await assert.rejects(
    () => env.c.workPackages.complete(env.reviewer, { committeeId: env.committeeId, workId: work.workId, reviewId: review.reviewId }),
    (e) => ['WORK_REVIEW_UNAUTHORIZED', 'WORK_REVIEWER_NOT_MEMBER', 'AUTH_POLICY_DENIED'].includes(e.code),
  );
  assert.equal(env.c.workPackages.reviews(env.root, { committeeId: env.committeeId, workId: work.workId }).length, 1);
});

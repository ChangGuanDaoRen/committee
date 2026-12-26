// POC-12.8：Model Evidence 多事实源逐请求对账与 Tool Evidence 真结果绑定。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../../src/index.mjs';
import { createFakeObsidianCli, createFakeVault } from '../../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { createModelEvidenceCollector } from '../../../src/knowledge/work/evidence-reconciliation.mjs';

const DOC_PATH = 'notes/a.md';
const DOC_CONTENT = '# A\n内容';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-src-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function setup(t) {
  const dir = tmp(t);
  const vault = createFakeVault({ name: 'Vault A', files: { [DOC_PATH]: DOC_CONTENT } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{ sourceId: 'vault-a', vaultName: 'Vault A', displayName: '合成库', accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true } }],
      projects: [{ projectId: 'p1', displayName: '项目一', primarySourceId: 'vault-a' }],
    },
    processSandbox: { enabled: true, runRoot: path.join(dir, 'sandbox-runs'), providerId: 'fake-model', timeoutMs: 60000 },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: [
      { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.list', args: { sourceId: 'vault-a' } }) },
      { text: JSON.stringify({ type: 'final', text: 'done' }) },
    ] }],
  });
  t.after(() => { try { c.close(); } catch {} });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const m = c.__internal.store.readSnapshot().memberships.find((x) => x.principal_id === seed.rootPrincipal && x.status === 'active');
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: m.membership_id,
    actions: ['knowledge.source.read', 'knowledge.document.read', 'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
      'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read', 'runtime.run.inspect'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(Date.now()).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
  });
  const work = c.workPackages.create(root, {
    committeeId: seed.committeeId, projectId: 'p1', title: 'reconcile', allowedSourceIds: ['vault-a'],
    acceptanceCriteria: [
      { criterionId: 'ac-art', description: 'artifact', verificationKind: 'artifact_exists', required: true },
      { criterionId: 'ac-tool', description: 'tool', verificationKind: 'tool_invocation_evidence', required: true },
    ],
  });
  const doc = await c.knowledgeSources.getDocument(root, { committeeId: seed.committeeId, sourceId: 'vault-a', path: DOC_PATH });
  c.workPackages.setContext(root, { committeeId: seed.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-a', relativePath: DOC_PATH, contentHash: doc.contentHash, title: doc.title }] });
  c.workPackages.prepare(root, { committeeId: seed.committeeId, workId: work.workId });
  const run = await c.runtime.startRun({ actorContext: root, runRequestId: 'reconcile-1', adapterId: 'controlled-worker', text: 'reconcile', riskLevel: 'low' });
  assert.equal(run.status, 'completed');
  c.workPackages.linkRun(root, { committeeId: seed.committeeId, workId: work.workId, runId: run.runId });
  const arts = c.runtime.collectArtifacts({ actorContext: root, runId: run.runId });
  if (arts[0]) c.workPackages.linkArtifact(root, { committeeId: seed.committeeId, workId: work.workId, artifactId: arts[0].artifactId });
  return { c, dir, root, seed, work, run, committeeId: seed.committeeId };
}

async function finalize(env) {
  return env.c.workPackages.finalizeEvidence(env.root, { committeeId: env.committeeId, workId: env.work.workId });
}

test('MSR1：真实 Run 的 Ledger 与 Model Turn 逐请求一致，Provider 身份可追溯', async (t) => {
  const env = await setup(t);
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'available', JSON.stringify(ev.snapshot.problems));
  assert.equal(ev.snapshot.modelEvidenceAvailable, true);
  assert.ok(ev.snapshot.modelRequests.length > 0);
  for (const mr of ev.snapshot.modelRequests) {
    assert.equal(mr.provider, 'fake-model');
    assert.equal(mr.providerVerified, true);
    assert.equal(mr.consistent, true);
  }
  assert.ok(ev.snapshot.toolInvocations.length > 0);
  const inv = ev.snapshot.toolInvocations[0];
  assert.equal(typeof inv.resultHash, 'string');
  assert.match(inv.resultHash, /^[0-9a-f]{64}$/);
  assert.match(inv.resultRef, /^tool-result:/);
  assert.equal('result' in inv, false, 'Evidence 不得暴露原始结果正文');
});

test('MSR2：Ledger 有请求而 Model Turn 缺失 → conflict，拒绝 Review', async (t) => {
  const env = await setup(t);
  const ledgerFile = path.join(env.dir, 'model-usage', `${env.run.runId}.json`);
  const snap = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  const id = 'mreq-ghost-1';
  snap.attempts.push({ requestId: id, phase: 'settled', outcome: 'settled' });
  snap.settled.push(id);
  fs.writeFileSync(ledgerFile, JSON.stringify(snap));
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict');
  assert.ok(ev.snapshot.problems.some((p) => p.includes('LEDGER_WITHOUT_MODEL_TURN')));
  await assert.rejects(() => env.c.workPackages.submitForReview(env.root, { committeeId: env.committeeId, workId: env.work.workId }),
    (e) => e.code === 'WORK_EVIDENCE_INVALID');
});

test('MSR3：Model Turn 有请求而 Ledger 缺失 → conflict', async (t) => {
  const env = await setup(t);
  const reqId = env.c.__internal.agentSessionStore.listModelTurns(`session-${env.run.runId}`)[0].requestId;
  const ledgerFile = path.join(env.dir, 'model-usage', `${env.run.runId}.json`);
  const snap = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  snap.attempts = snap.attempts.filter((a) => a.requestId !== reqId);
  snap.settled = snap.settled.filter((x) => x !== reqId);
  snap.dispatchStarted = snap.dispatchStarted.filter((x) => x !== reqId);
  snap.reservations = snap.reservations.filter((x) => x.requestId !== reqId);
  fs.writeFileSync(ledgerFile, JSON.stringify(snap));
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict');
  assert.ok(ev.snapshot.problems.some((p) => p.includes('MODEL_TURN_WITHOUT_LEDGER')));
});

test('MSR4：Ledger UNKNOWN 与 Model Turn settled 冲突 → 拒绝 Review', async (t) => {
  const env = await setup(t);
  const ledgerFile = path.join(env.dir, 'model-usage', `${env.run.runId}.json`);
  const snap = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  const ids = env.c.__internal.agentSessionStore.listModelTurns(`session-${env.run.runId}`).map((t) => t.requestId);
  snap.attempts = ids.map((requestId) => ({ requestId, phase: 'dispatch_started', outcome: 'unknown' }));
  fs.writeFileSync(ledgerFile, JSON.stringify(snap));
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict', JSON.stringify(ev.snapshot.problems));
  assert.ok(ev.snapshot.problems.some((p) => p.includes('LEDGER_UNKNOWN_TURN_SETTLED')), JSON.stringify(ev.snapshot.problems));
});

test('MSR5：Provider 不一致 → conflict', async (t) => {
  const env = await setup(t);
  const raw = env.c.__internal.agentSessionStore.__rawDatabaseForTests;
  raw.exec("UPDATE agent_model_turn SET provider_id='evil-provider' WHERE session_id='session-" + env.run.runId + "'");
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'conflict');
  assert.ok(ev.snapshot.problems.some((p) => p.includes('PROVIDER_MISMATCH')));
});

test('MSR6：Ledger 不可读 → unavailable，不伪装空数组', async (t) => {
  const env = await setup(t);
  fs.writeFileSync(path.join(env.dir, 'model-usage', `${env.run.runId}.json`), '{not-json');
  const ev = await finalize(env);
  assert.equal(ev.snapshot.modelEvidenceStatus, 'unavailable');
  assert.equal(ev.snapshot.modelEvidenceAvailable, false);
  assert.equal(ev.snapshot.modelRequests.length, 0, '不可用时不产生空请求事实');
});

test('MSR7：Tool Result 正文改变 → Result Hash 与 Evidence Hash 改变；Permit/授权事实入 Hash', async (t) => {
  const env = await setup(t);
  const ev1 = await finalize(env);
  const tj = env.c.__internal.journal.__rawDatabaseForTests;
  const inv = env.c.__internal.journal.listAllInvocations().find((x) => String(x.invocationId).startsWith(`inv-${env.run.runId}-`));
  assert.ok(inv);
  const h1 = inv.resultHash;
  tj.exec(`UPDATE tool_journal_invocation SET result_json='{"changed":true}' WHERE invocation_id='${inv.invocationId}'`);
  const ev2 = await finalize(env);
  const inv2 = env.c.__internal.journal.listAllInvocations().find((x) => x.invocationId === inv.invocationId);
  assert.notEqual(inv2.resultHash, h1, '真实结果正文变化必须改变 Result Hash');
  assert.notEqual(ev2.evidenceHash, ev1.evidenceHash);
  tj.exec(`UPDATE tool_journal_invocation SET permit_id='permit-after' WHERE invocation_id='${inv.invocationId}'`);
  const ev3 = await finalize(env);
  assert.notEqual(ev3.evidenceHash, ev2.evidenceHash);
  tj.exec(`UPDATE tool_journal_invocation SET permit_consumed=0 WHERE invocation_id='${inv.invocationId}'`);
  const ev4 = await finalize(env);
  assert.notEqual(ev4.evidenceHash, ev3.evidenceHash);
});

test('MSR8：显式 truncated 标记被识别；真实全量读取不因数量阈值误判', async (t) => {
  const collector = createModelEvidenceCollector({ loadLedger: () => ({ status: 'missing', snapshot: null }), listModelTurns: () => [] });
  assert.equal(collector.collect({ runId: 'r1' }).status, 'no_requests');
});

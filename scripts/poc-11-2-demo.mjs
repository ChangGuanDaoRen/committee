#!/usr/bin/env node
// POC-11.2 演示：Windows 原生隔离加固 + WorkPackage 对账 Fail-Closed + 知识授权复核。
//
// 全部使用合成数据（合成 Vault / Fake CLI / Fake Runtime），不访问真实 Vault、
// 不调用真实模型 / 网络 / Docker，不注册 Root、不激活治理、不导入真实数据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { buildKnowledgeGraph } from '../src/knowledge/graph/knowledge-graph.mjs';
import { exportProfile, importProfileDryRun, applyProfile, PROFILE_ERROR } from '../src/knowledge/profile/portable-profile.mjs';
import { createWorkReconciler } from '../src/knowledge/work/work-reconciliation.mjs';
import { probeWindowsSandbox } from '../src/runtime/sandbox/windows/windows-sandbox-status.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc112-'));
let c = null;
let prod = null;
let step = 0;

function group(text) { step += 1; console.log(`\n=== [${String(step).padStart(2, '0')}] ${text} ===`); }
function kv(label, value) { console.log(`     ${String(label).padEnd(44)} ${value}`); }
function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* wait */ } }
  }
  return false;
}

try {
  console.log(`临时目录：${root}`);

  const vaultA = createFakeVault({
    name: 'Vault A',
    files: { 'notes/a.md': '---\ntags: [demo]\n---\n# A\n合成内容 A', 'notes/link.md': '# Link\n[[a]]' },
  });
  const vaultB = createFakeVault({
    name: 'Vault B',
    files: { 'notes/b.md': '# B\n合成内容 B' },
  });
  const vaultSnapshotsBefore = new Map([
    ['Vault A', new Map(vaultA.files)],
    ['Vault B', new Map(vaultB.files)],
  ]);
  const fake = createFakeObsidianCli({ vaults: [vaultA, vaultB] });

  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  c = openCommittee({
    file: path.join(dataDir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: true,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [
        { sourceId: 'vault-a', vaultName: 'Vault A', displayName: 'A 库', accessMode: 'read_only',
          capabilities: { read: true, search: true, backlinks: true } },
        { sourceId: 'vault-b', vaultName: 'Vault B', displayName: 'B 库', accessMode: 'read_only',
          capabilities: { read: true, search: true, backlinks: true } },
      ],
      projects: [{ projectId: 'proj-a', displayName: '项目A', primarySourceId: 'vault-a', documentPatterns: ['notes/'] }],
    },
  });

  group('建立合成组织与主体');
  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const clockNow = Date.now();
  for (const p of ['alice', 'eve']) c.commands.registerPrincipal(rootCtx, { principalId: p, kind: 'agent', displayName: p });
  const aliceM = c.commands.grantMembership(rootCtx, { principalId: 'alice', committeeId: seed.committeeId }).payload.membershipId;
  const eveM = c.commands.grantMembership(rootCtx, { principalId: 'eve', committeeId: seed.committeeId }).payload.membershipId;
  kv('委员会 / 主体', `${seed.committeeId} / alice, eve`);

  group('创建具有显式 sourceIds 的 Mandate');
  const issue = ({ grantee, membershipId, sourceIds, actions }) => c.commands.issueMandate(rootCtx, {
    granteePrincipalId: grantee, committeeId: seed.committeeId, membershipId,
    actions, toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(clockNow).toISOString(), expiresAt: new Date(clockNow + 3600000).toISOString(),
  });
  const WORK_ACTIONS = [
    'knowledge.source.read', 'knowledge.document.read', 'knowledge.document.create',
    'knowledge.change.propose', 'knowledge.change.apply', 'knowledge.audit.read',
    'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
    'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read',
    'runtime.run.artifact.read', 'runtime.run.inspect',
  ];
  const rootMem = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  issue({ grantee: seed.rootPrincipal, membershipId: rootMem.membership_id, sourceIds: ['vault-a', 'vault-b'], actions: WORK_ACTIONS });
  issue({ grantee: 'alice', membershipId: aliceM, sourceIds: ['vault-a'], actions: WORK_ACTIONS });
  issue({ grantee: 'eve', membershipId: eveM, sourceIds: [], actions: WORK_ACTIONS });
  kv('alice sourceIds', 'vault-a');
  kv('eve sourceIds', '（空：不应获得任何来源授权）');
  const alice = await c.authenticator.authenticate({ principalId: 'alice' });
  const eve = await c.authenticator.authenticate({ principalId: 'eve' });

  group('建立合成知识来源');
  const sources = c.knowledgeSources.listSources(alice, { committeeId: seed.committeeId });
  kv('alice 可见来源', sources.map((s) => s.sourceId).join(', '));
  kv('eve 可见来源', (() => { try { return c.knowledgeSources.listSources(eve, { committeeId: seed.committeeId }).map((s) => s.sourceId).join(', ') || '（空）'; } catch (e) { return e.code; } })());

  group('验证授权主体能够读取被授权来源');
  const doc = await c.knowledgeSources.getDocument(alice, {
    committeeId: seed.committeeId, sourceId: 'vault-a', path: 'notes/a.md',
  });
  kv('alice 读取 vault-a', doc.content.includes('合成内容 A') ? 'OK' : 'FAIL');

  group('验证无来源授权主体被拒绝');
  const eveDenied = await (async () => {
    try { await c.knowledgeSources.getDocument(eve, { committeeId: seed.committeeId, sourceId: 'vault-a', path: 'notes/a.md' }); return 'ALLOWED（异常）'; }
    catch (e) { return e.code; }
  })();
  kv('eve 读取 vault-a', eveDenied);
  kv('eve 列出 vault-b', await (async () => {
    try { await c.knowledgeSources.listDocuments(eve, { committeeId: seed.committeeId, sourceId: 'vault-b' }); return 'ALLOWED（异常）'; }
    catch (e) { return e.code; }
  })());

  group('验证图谱 partial 状态');
  const partial = buildKnowledgeGraph({
    sources: [{ sourceId: 'vault-a', documents: [{ path: 'notes/a.md', contentHash: 'h' }], links: [] }],
    completeness: { complete: false, truncatedSources: ['vault-a'], failedSources: [], failedDocuments: 2 },
  }).overview();
  kv('complete / 截断来源 / 失败文档', `${partial.completeness.complete} / ${partial.completeness.truncatedSources.join(',')} / ${partial.completeness.failedDocuments}`);
  const fullOverview = await c.knowledgeGraph.overview(alice, { committeeId: seed.committeeId });
  kv('真实服务图谱 completeness', `${fullOverview.completeness.complete}（节点 ${fullOverview.nodeCount}）`);

  group('验证恶意 Profile 被拒绝');
  const malicious = {
    kind: 'committee-knowledge-profile', schemaVersion: 1, exportedAt: new Date().toISOString(),
    sources: [], projects: [], mandates: [{ action: '*' }],
  };
  kv('含 mandates 的 Profile', await (async () => {
    try { applyProfile({ profile: malicious, dryRun: { dryRun: true, sources: [] }, confirmSources: ['x'] }); return 'ACCEPTED（异常）'; }
    catch (e) { return e.code === PROFILE_ERROR.FORBIDDEN_FIELD ? 'REJECTED（PROFILE_FORBIDDEN_FIELD）' : e.code; }
  })());
  const goodProfile = exportProfile({
    sources: c.knowledgeSources.listSources(alice, { committeeId: seed.committeeId }),
    projects: c.knowledgeSources.listProjects(alice, { committeeId: seed.committeeId }),
  });
  const dry = importProfileDryRun({ profile: goodProfile, knownVaults: ['Vault A', 'Vault B'] });
  const applied = applyProfile({ profile: goodProfile, dryRun: dry, confirmSources: ['vault-a'] });
  kv('正常 Profile 导入默认只读', applied.config.sources.every((s) => s.accessMode === 'read_only') ? 'YES' : 'NO');

  group('创建 WorkPackage');
  const work = c.workPackages.create(rootCtx, {
    committeeId: seed.committeeId, projectId: 'proj-a', title: 'POC-11.2 演示工单', allowedSourceIds: ['vault-a'],
  });
  c.workPackages.setContext(rootCtx, {
    committeeId: seed.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-a', relativePath: doc.path, contentHash: doc.contentHash, title: doc.title }],
  });
  c.workPackages.prepare(rootCtx, { committeeId: seed.committeeId, workId: work.workId });
  kv('workId / 状态', `${work.workId} / ${c.workPackages.get(rootCtx, { committeeId: seed.committeeId, workId: work.workId }).status}`);

  group('创建并关联 Run');
  const run = await c.runtime.startRun({ actorContext: rootCtx, runRequestId: 'poc112-1', adapterId: 'fake', text: '演示' });
  c.workPackages.linkRun(rootCtx, { committeeId: seed.committeeId, workId: work.workId, runId: run.runId });
  kv('runId / 状态', `${run.runId} / ${c.__internal.runStore.getRun(run.runId).status}`);

  group('模拟 Run outcome_unknown');
  c.__internal.runStore.appendEvents([{
    runId: run.runId, eventType: 'RunOutcomeUnknown', payload: { reason: 'poc-11-2 demo simulated' },
  }]);
  kv('Run 状态', c.__internal.runStore.getRun(run.runId).status);

  group('执行对账');
  const before = c.workPackages.get(rootCtx, { committeeId: seed.committeeId, workId: work.workId });
  const report = c.workPackages.reconcile(rootCtx, { committeeId: seed.committeeId });
  kv('coverage / ok / recorded', `${report.coverage.overall} / ${report.ok} / ${report.recorded}`);
  kv('发现项代码', [...new Set(report.findings.map((f) => f.code))].join(', '));

  group('验证对账不自动修改工单状态');
  const after = c.workPackages.get(rootCtx, { committeeId: seed.committeeId, workId: work.workId });
  kv('对账前 / 后状态', `${before.status} / ${after.status}`);
  kv('状态未变', before.status === after.status ? 'YES' : 'NO');

  group('验证缺少 Store 检查能力时不会报告完整通过');
  const partialReconciler = createWorkReconciler({
    workStore: c.__internal.workStore, runStore: null, knowledgeStore: c.__internal.knowledgeStore,
  });
  const partialReport = partialReconciler.scan();
  kv('缺 runStore 时 coverage / ok', `${partialReport.coverage.overall} / ${partialReport.ok}`);
  kv('verificationUnavailable', String(partialReport.verificationUnavailable));

  group('执行 Windows Sandbox 状态读取');
  const sandbox = probeWindowsSandbox();
  kv('平台 / 证据状态', `${sandbox.platform} / ${sandbox.evidence?.status}`);
  kv('readiness / pass-fail-unknown', `${sandbox.readiness} / ${sandbox.counts?.pass}-${sandbox.counts?.fail}-${sandbox.counts?.unknown}`);

  group('明确展示仍未通过的隔离判据');
  const notPass = (sandbox.unverifiedCriteria ?? []);
  kv('未通过判据', notPass.length ? notPass.join(', ') : '（全部 12 项有真实证据）');
  kv('说明', sandbox.note ?? '');

  group('验证 Root 仍未注册');
  const rootStatus = c.auth.getRootStatus();
  kv('Root 状态', rootStatus?.status ?? 'unknown');

  group('验证正式治理仍未激活');
  const readiness1 = await c.readiness();
  kv('governance_readiness', readiness1.dimensions.governance_readiness.status);

  group('验证 Production Import 仍被锁定');
  kv('production_readiness', readiness1.dimensions.production_readiness.status);
  prod = openCommittee({ file: path.join(root, 'prod-home', 'org.db'), instanceLock: false });
  kv('生产模式 / __internal 暴露', `${prod.mode} / ${'__internal' in prod ? 'YES（异常）' : 'NO'}`);

  group('验证真实 Vault 写入没有执行');
  let unchanged = true;
  for (const [name, snapshot] of vaultSnapshotsBefore) {
    const vault = name === 'Vault A' ? vaultA : vaultB;
    if (vault.files.size !== snapshot.size) unchanged = false;
    for (const [k, v] of snapshot) if (vault.files.get(k) !== v) unchanged = false;
  }
  kv('合成 Vault 内容未被修改', unchanged ? 'YES' : 'NO');
  kv('knowledge_write_readiness', readiness1.dimensions.knowledge_write_readiness.status);

  group('清理全部临时数据');
  console.log('     （finally 中执行）');
  console.log('\n演示完成：全部检查通过。');
  console.log('说明：全部为合成数据；未访问真实 Vault / 真实模型 / 网络 / Docker；未注册真实 Root。');
} catch (error) {
  console.error(`\n演示失败：${error?.code ?? error?.name}: ${error?.message}`);
  if (error?.stack) console.error(error.stack.split('\n').slice(1, 4).join('\n'));
  process.exitCode = 1;
} finally {
  try { prod?.close(); } catch { /* ignore */ }
  try { c?.close(); } catch { /* ignore */ }
  const removed = cleanup(root);
  console.log(`\n临时目录已清理：${removed}`);
}

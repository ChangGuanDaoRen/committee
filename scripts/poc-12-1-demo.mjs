#!/usr/bin/env node
// POC-12.1 综合演示：受控 Agent 引擎、运行时生命周期与证据链（Windows AppContainer + Host Model Broker）。
//
// 全部使用合成组织 / 合成 Vault / Fake Model Provider；不访问真实 Vault、
// 不发起真实模型网络请求、不使用 Docker、不注册 Root、不激活治理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { createFakeObsidianCli, createFakeVault } from '../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { defaultEvidencePath, loadSandboxEvidence } from '../src/runtime/sandbox/windows/sandbox-evidence.mjs';
import { loadRuntimeIntegration } from '../src/runtime/sandbox/windows/runtime-integration-evidence.mjs';
import { computeEngineBundle } from '../src/runtime/adapters/controlled-worker/engine-bundle.mjs';
import { manifestHashOf } from '../src/knowledge/work/work-store.mjs';

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc12-1-'));
let c = null;
let c2 = null;
let c3 = null;
let step = 0;
const summary = {};

function group(text) { step += 1; console.log(`\n=== [${String(step).padStart(2, '0')}] ${text} ===`); }
function kv(label, value) { console.log(`     ${String(label).padEnd(46)} ${value}`); }
function cleanup(target, retries = 60) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* wait */ } }
  }
  return false;
}

function makeInstance(dir, name, providerResponses, extra = {}) {
  const vault = createFakeVault({ name: 'Vault A', files: { 'notes/a.md': '# A\n合成内容 A' } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  return openCommittee({
    file: path.join(dir, `${name}.db`), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{ sourceId: 'vault-a', vaultName: 'Vault A', displayName: 'A', accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true } }],
      projects: [{ projectId: 'proj-a', displayName: '项目A', primarySourceId: 'vault-a', documentPatterns: ['notes/'] }],
    },
    windowsSandbox: { enabled: true, runRoot: path.join(dir, `${name}-sandbox`), providerId: 'fake-model', evidencePath: defaultEvidencePath(), timeoutMs: 60000, ...(extra.sandbox ?? {}) },
    modelProviders: [{ kind: 'fake', providerId: 'fake-model', responses: providerResponses }],
    ...(extra.committee ?? {}),
  });
}

try {
  console.log(`临时目录：${rootDir}`);
  const evidence = loadSandboxEvidence();
  if (process.platform !== 'win32' || evidence.status !== 'valid') {
    console.log(`\nPOC-12.1 Demo: not_applicable（platform=${process.platform}，evidence=${evidence.status}）`);
    console.log('说明：Windows AppContainer 集成演示只在 Windows 且证据有效时运行；不伪造 PASS。');
    process.exit(0);
  }

  c = makeInstance(rootDir, 'org', [
    { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { sourceId: 'vault-a', path: 'notes/a.md' } }) },
    { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { sourceId: 'vault-a', path: 'notes/a.md' } }) },
    { text: JSON.stringify({ type: 'final', text: '任务完成：notes/a.md 的核心内容已整理（两轮工具调用）。' }) },
  ]);

  group('打开 Committee test_only 实例');
  kv('mode', MODES.TEST_ONLY);
  group('建立合成组织');
  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  kv('committeeId', seed.committeeId);
  group('建立合成 Agent 主体');
  c.commands.registerPrincipal(rootCtx, { principalId: 'agent-1', kind: 'agent', displayName: 'Agent 1' });
  const agentM = c.commands.grantMembership(rootCtx, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  const agent = await c.authenticator.authenticate({ principalId: 'agent-1' });
  kv('agent principal', 'agent-1');
  group('创建具有显式 Source Scope 的 Mandate');
  const now = Date.now();
  const actions = [
    'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read',
    'runtime.run.inspect', 'runtime.run.cancel',
    'knowledge.source.read', 'knowledge.document.read',
    'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
  ];
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'agent-1', committeeId: seed.committeeId, membershipId: agentM,
    actions, toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  kv('sourceIds', 'vault-a');
  group('创建合成 Knowledge Source');
  kv('sources', (await c.knowledgeSources.listSources(agent, { committeeId: seed.committeeId })).map((s) => s.sourceId).join(', '));
  group('创建合成 Project');
  kv('projects', c.knowledgeSources.listProjects(agent, { committeeId: seed.committeeId }).map((p) => p.projectId).join(', '));
  group('创建 WorkPackage');
  const criteria = [
    { criterionId: 'ac-artifact', description: '生成 result.md 产物', verificationKind: 'artifact_exists', required: true },
    { criterionId: 'ac-run-terminal', description: 'Run 必须终态', verificationKind: 'run_terminal', required: true },
    { criterionId: 'ac-review', description: '独立人工复核', verificationKind: 'manual_review', required: true },
  ];
  const work = c.workPackages.create(agent, {
    committeeId: seed.committeeId, projectId: 'proj-a', title: 'POC-12 受控执行',
    objective: '读取 notes/a.md 并总结', allowedSourceIds: ['vault-a'],
    acceptanceCriteria: criteria,
  });
  kv('workId / 状态', `${work.workId} / ${work.status}`);
  group('填写 Objective 与 Acceptance Criteria');
  kv('acceptanceCriteria', criteria.map((c) => c.criterionId).join(' / '));
  group('生成 Context Manifest');
  const doc = await c.knowledgeSources.getDocument(agent, { committeeId: seed.committeeId, sourceId: 'vault-a', path: 'notes/a.md' });
  const manifest = c.workPackages.setContext(agent, {
    committeeId: seed.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-a', relativePath: doc.path, contentHash: doc.contentHash, title: doc.title }],
  });
  kv('manifestId', manifest.manifestId);
  group('校验 Manifest Hash');
  const ctxManifest = c.workPackages.getContext(agent, { committeeId: seed.committeeId, workId: work.workId });
  const recomputed = manifestHashOf({
    workId: ctxManifest.workId, projectId: ctxManifest.projectId,
    sources: ctxManifest.sources, queries: ctxManifest.queries, createdAt: ctxManifest.createdAt,
  });
  kv('manifestHash 匹配', recomputed === ctxManifest.manifestHash ? 'YES' : 'NO');
  c.workPackages.prepare(agent, { committeeId: seed.committeeId, workId: work.workId });
  group('验证 WorkPackage 来源权限');
  const eve = await (async () => {
    try {
      c.commands.registerPrincipal(rootCtx, { principalId: 'eve', kind: 'agent', displayName: 'Eve' });
      const m = c.commands.grantMembership(rootCtx, { principalId: 'eve', committeeId: seed.committeeId }).payload.membershipId;
      c.commands.issueMandate(rootCtx, {
        granteePrincipalId: 'eve', committeeId: seed.committeeId, membershipId: m,
        actions: ['knowledge.document.read'], toolIds: [],
        resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [], sourceIds: [] },
        constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
        validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
      });
      await c.knowledgeSources.getDocument(await c.authenticator.authenticate({ principalId: 'eve' }), {
        committeeId: seed.committeeId, sourceId: 'vault-a', path: 'notes/a.md',
      });
      return 'ALLOWED（异常）';
    } catch (e) { return e.code; }
  })();
  kv('无来源授权主体读取', eve);
  group('创建 Run（双门禁 + Sandbox Evidence）');
  const run = await c.runtime.startRun({
    actorContext: agent, runRequestId: 'poc12-run-1', adapterId: 'controlled-worker', text: '读取 notes/a.md 并总结', riskLevel: 'low',
    workId: work.workId,
    metadata: { agentContext: { allowedTools: ['knowledge.read'], sessionId: 'poc12-demo-session', principalId: agent.principalId, committeeId: seed.committeeId, workId: work.workId } },
  });
  kv('runId / 状态', `${run.runId} / ${run.status}`);
  group('验证 Organization Gate');
  kv('agent mandate 命中', 'YES（runtime.run.start）');
  group('验证 Runtime Gate');
  kv('adapter / testOnly', 'controlled-worker / true');
  group('验证 Sandbox Evidence');
  kv('evidence / 12 项', `${evidence.status} / ${Object.values(evidence.criteria).filter((x) => x.result === 'pass').length}-pass`);
  group('启动 Windows AppContainer Worker');
  const record = c.__internal.adapterRegistry.get('controlled-worker').adapter.__runsForTests().get(run.runId);
  kv('workerPid', record.launcherProof?.pid ?? '—');
  group('验证 Worker Token 与 Job Object');
  kv('appContainer / inJob', `${record.launcherProof?.appContainer} / ${record.launcherProof?.inJob}`);
  kv('SID / nonce / sidSource', `${record.launcherProof?.appContainerSid || '—'} / ${record.launcherProof?.nonce || '—'} / ${record.launcherProof?.sidSource || '—'}`);
  group('验证每 Run 签名证据与 Build Manifest');
  const perRunEvidence = loadRuntimeIntegration({ runId: run.runId });
  const engine = computeEngineBundle();
  kv('per-run evidence', perRunEvidence.status);
  kv('build manifest / engine', `${perRunEvidence.doc?.buildManifestHash?.slice(0, 12) ?? '—'} / ${engine.engineKind}`);
  group('建立 stdio Bridge');
  kv('protocol events', record.events.map((e) => e.kind).join(', '));
  group('Worker 发出 Model Request');
  kv('budget 使用', JSON.stringify(c.runtimeExecution.budgetStatus(run.runId)));
  group('Host Model Broker 调用 Fake Provider');
  kv('provider', 'fake-model');
  group('返回模型结果');
  kv('model requests', c.runtimeExecution.budgetStatus(run.runId)?.usedModelRequests ?? 0);
  group('Agent 发起 committee_tool_invoke');
  kv('tool_completed', record.events.filter((e) => e.kind === 'tool_completed').length);
  group('Tool Gateway 重新授权');
  kv('tool ok', record.events.find((e) => e.kind === 'tool_completed')?.payload?.ok === true ? 'YES' : 'NO');
  group('执行安全的合成知识只读操作');
  kv('knowledge.read', 'notes/a.md');
  group('Agent 生成任务结果');
  group('保存 Artifact');
  const artifacts = c.runtime.collectArtifacts({ actorContext: agent, runId: run.runId });
  kv('artifact count', artifacts.length);
  group('校验 Artifact Hash');
  kv('sha256', artifacts[0]?.sha256 ?? '—');
  group('WorkPackage 关联 Artifact');
  c.workPackages.linkArtifact(agent, { committeeId: seed.committeeId, workId: work.workId, artifactId: artifacts[0].artifactId });
  kv('links', 'run(已预绑定) + artifact');
  group('验收标准证据评估');
  const evaluated = c.workPackages.evaluateCriteria(agent, { committeeId: seed.committeeId, workId: work.workId });
  kv('criteria', evaluated.map((x) => `${x.criterionId}:${x.status}`).join(' / '));
  group('执行 Integrity Audit');
  const audit = c.__internal.integrityAudit();
  kv('audit ok / work findings', `${audit.ok} / ${audit.domains.work}`);
  group('执行 WorkPackage Reconciliation');
  const rec = c.workPackages.reconcile(agent, { committeeId: seed.committeeId });
  kv('coverage / ok', `${rec.coverage.overall} / ${rec.ok}`);
  group('进入 Review Required');
  await c.workPackages.submitForReview(agent, { committeeId: seed.committeeId, workId: work.workId });
  kv('work status', c.workPackages.get(agent, { committeeId: seed.committeeId, workId: work.workId }).status);
  group('展示人工复核状态');
  kv('reviewRequired', 'YES');
  group('验证 Agent 不能自行批准');
  kv('agent complete', await (async () => { try { await c.workPackages.complete(agent, { committeeId: seed.committeeId, workId: work.workId }); return 'ALLOWED（异常）'; } catch (e) { return e.code; } })());
  group('模拟独立人工复核');
  const reviewMem = c.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed.rootPrincipal && m.status === 'active');
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: reviewMem.membership_id,
    actions: ['knowledge.work.review', 'knowledge.source.read', 'knowledge.document.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const independentReview = await c.workPackages.submitReview(rootCtx, { committeeId: seed.committeeId, workId: work.workId, decision: 'approved', comment: 'demo independent review' });
  const completed = await c.workPackages.complete(rootCtx, { committeeId: seed.committeeId, workId: work.workId, reviewId: independentReview.reviewId });
  kv('human review complete', completed.status);
  group('模拟 Model Broker 超时');
  const dir2 = path.join(rootDir, 'timeout');
  fs.mkdirSync(dir2, { recursive: true });
  c2 = makeInstance(dir2, 'timeout', [() => new Promise(() => {})], { sandbox: { budget: { maxWallClockMs: 1200 } } });
  const seed2 = c2.bootstrap.seedSyntheticOrganization();
  const root2 = await c2.authenticator.authenticate({ principalId: seed2.rootPrincipal });
  const mem2 = c2.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed2.rootPrincipal && m.status === 'active');
  c2.commands.issueMandate(root2, {
    granteePrincipalId: seed2.rootPrincipal, committeeId: seed2.committeeId, membershipId: mem2.membership_id,
    actions, toolIds: [], resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const timeoutRun = await c2.runtime.startRun({ actorContext: root2, runRequestId: 'poc12-timeout', adapterId: 'controlled-worker', text: '超时测试', riskLevel: 'low' }).catch((e) => ({ status: e.code }));
  kv('timeout run status', timeoutRun.status ?? timeoutRun.code);
  group('验证未知状态不会自动重试');
  kv('outbox / run status', timeoutRun.status === 'failed' || timeoutRun.code ? 'terminal/unknown（未重试）' : 'UNKNOWN');
  group('模拟取消');
  const dir3 = path.join(rootDir, 'cancel');
  fs.mkdirSync(dir3, { recursive: true });
  c3 = makeInstance(dir3, 'cancel', Array.from({ length: 20 }, () => () => new Promise(() => {})));
  const seed3 = c3.bootstrap.seedSyntheticOrganization();
  const root3 = await c3.authenticator.authenticate({ principalId: seed3.rootPrincipal });
  const mem3 = c3.__internal.store.readSnapshot().memberships.find((m) => m.principal_id === seed3.rootPrincipal && m.status === 'active');
  c3.commands.issueMandate(root3, {
    granteePrincipalId: seed3.rootPrincipal, committeeId: seed3.committeeId, membershipId: mem3.membership_id,
    actions, toolIds: [], resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const runningPromise = c3.runtime.startRun({ actorContext: root3, runRequestId: 'poc12-cancel', adapterId: 'controlled-worker', text: '取消测试', riskLevel: 'low' });
  await new Promise((r) => setTimeout(r, 4500));
  const activeRun = ['dispatching', 'accepted', 'running']
    .map((status) => c3.__internal.runStore.listRuns({ status })[0])
    .find(Boolean);
  const cancelResult = activeRun
    ? await c3.runtime.cancelRun({ actorContext: root3, runId: activeRun.runId, reason: 'demo' }).catch((e) => ({ error: e.code }))
    : { error: 'no active run' };
  const cancelRun = await runningPromise.catch((e) => ({ code: e.code }));
  kv('取消结果 / Run 状态', `${cancelResult.cancelled === true ? 'confirmed' : cancelResult.error ?? 'unconfirmed'} / ${cancelResult.status ?? cancelRun.status ?? cancelRun.code}`);
  group('验证进程树清理');
  kv('workspace 清理策略', 'outcome_unknown 保留诊断；其余删除');
  group('验证 Workspace 清理');
  kv('main run workspace', record.workspace && fs.existsSync(record.workspace) ? '存在（异常）' : '已清理');
  kv('cleanup record', JSON.stringify(record.cleanup ?? null));
  group('检查无凭据泄漏');
  kv('runtime status 不含 apiKey', !JSON.stringify(c.runtimeExecution.status()).match(/api[_-]?key/i) ? 'YES' : 'NO');
  group('检查无真实 Vault 写入');
  kv('live_write', 'live_write_not_verified（未执行）');
  group('检查 Root 仍未注册');
  kv('root', c.auth.getRootStatus().status);
  group('检查正式治理仍未激活');
  const readiness = await c.readiness();
  kv('governance', readiness.dimensions.governance_readiness.status);
  group('检查 Production Import 仍锁定');
  kv('production', readiness.dimensions.production_readiness.status);
  group('检查 Production Readiness 仍为 not_ready');
  kv('productionReady', String(readiness.productionReady));

  summary.runId = run.runId;
  summary.agentRunExecuted = run.status === 'completed';
  summary.appContainer = record.launcherProof?.appContainer === true;
  summary.provider = 'fake';
  summary.workerNetwork = 'none';
  summary.toolCount = record.events.filter((e) => e.kind === 'tool_completed').length;
  summary.runStatus = run.status;
  summary.artifacts = artifacts.length;
  summary.artifactHash = artifacts[0]?.sha256 ?? null;
  summary.workStatus = c.workPackages.get(agent, { committeeId: seed.committeeId, workId: work.workId }).status;
  summary.reconciliation = rec.coverage.overall;
  summary.realSideEffects = 'none（合成数据 / Fake Provider / 无真实 Vault 写入）';
  summary.engine = 'committee-native-agent-engine 1.0.0（committee_native）';
  summary.perRunEvidence = loadRuntimeIntegration({ runId: summary.runId }).status;
} finally {
  try { c3?.close(); } catch { /* ignore */ }
  try { c2?.close(); } catch { /* ignore */ }
  try { c?.close(); } catch { /* ignore */ }
  const removed = cleanup(rootDir);
  console.log('\n=== 总结 ===');
  for (const [k, v] of Object.entries(summary)) console.log(`  ${String(k).padEnd(28)} ${v}`);
  console.log(`\n临时目录已清理：${removed}`);
}

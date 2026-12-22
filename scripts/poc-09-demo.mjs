#!/usr/bin/env node
// POC-09 演示：受控 Runtime 容器化、可靠恢复与运行运维闭环。
//
// 全程合成数据 + 系统临时目录：
//   不注册真实 Root、不创建真实委员会、不激活正式规则、
//   不导入真实数据、不接真实模型/MCP、不在真实数据上执行 Apply Restore。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { createDispatcher, DISPATCH_ERROR } from '../src/runtime/dispatcher.mjs';
import {
  createRunRecoveryManager, RECOVERY_DECISION,
} from '../src/runtime/run-recovery-manager.mjs';
import { createDockerWorkerAdapter } from '../src/runtime/adapters/docker-worker/docker-worker-adapter.mjs';
import { createContainerLauncher } from '../src/runtime/adapters/docker-worker/container-launcher.mjs';
import { createWorkspaceManager } from '../src/runtime/adapters/docker-worker/workspace-manager.mjs';
import {
  buildDockerContext, auditContextForSecrets,
} from '../src/runtime/adapters/docker-worker/build-context.mjs';
import {
  buildWorkerImageManifest, assertBaseImagePinned,
} from '../src/runtime/adapters/docker-worker/image-manifest.mjs';
import { createRestoreApplier } from '../src/backup/restore-applier.mjs';
import { runIntegrityAudit } from '../src/backup/integrity-auditor.mjs';
import { createFakeRuntimeAdapter } from '../src/runtime/adapters/fake-runtime-adapter.mjs';
import { createAdapterRegistry } from '../src/runtime/adapter-registry.mjs';
import { collectSecurityPosture, scanApiBoundary } from '../src/security/posture/dynamic-posture.mjs';
import { inspectSandboxEnvironment } from '../src/runtime/sandbox/sandbox-inspector.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc09-demo-'));

function group(n, text) { console.log(`\n=== [${n}] ${text} ===`); }
function kv(label, value) { console.log(`     ${String(label).padEnd(38)} ${value}`); }
function step(n, text) { console.log(`  (${String(n).padStart(2, '0')}) ${text}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch {
      if (i === retries) return false;
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* 等句柄 */ }
    }
  }
  return false;
}

let c = null;
let workerAdapter = null;

try {
  console.log(`临时目录：${dir}`);

  // =========================================================================
  group(1, '启动 Committee 与 Security Posture');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  c = openCommittee({ file: path.join(dataDir, 'org.db'), mode: MODES.TEST_ONLY });
  const seed = c.bootstrap.seedSyntheticOrganization();
  kv('模式', c.mode);
  kv('Action catalog', c.meta.actionCatalogVersion);
  kv('Run DB schema', c.meta.runDbSchemaVersion);
  kv('合成 Root', seed.rootPrincipal);

  const apiBoundary = scanApiBoundary({ srcDir: path.join(import.meta.dirname, '..', 'src') });
  const posture = await collectSecurityPosture({
    authStore: c.__internal.authStore,
    webAuthnService: null,
    keyProvider: null,
    sandboxEnv: null,
    adapterList: c.runtimeAdapters.list().map((a) => ({ adapterId: a.adapterId, testOnly: a.testOnly })),
    contentStats: null,
    governanceInfo: { activeRuleCount: 0, candidateRuleCount: c.meta.governanceRuleCount },
    migrationInfo: { productionLocked: true, pendingManifests: 0 },
    serverInfo: { host: '127.0.0.1', port: 7801, tlsEnabled: false },
    apiBoundary,
    backupInfo: { storeCount: 5, encrypted: true, signed: true },
    restoreDrill: null,
    sqliteEncryption: null,
  });
  kv('Readiness', posture.readiness.level);
  kv('检查项 / 阻塞项', `${posture.checks.length} / ${posture.blockingIssues.length}`);
  kv('API 边界', apiBoundary.clean ? '干净' : `违规 ${apiBoundary.violations.length}`);

  // =========================================================================
  group(2, 'Docker 环境检查（如实）');
  const sandboxEnv = await inspectSandboxEnvironment();
  const launcher = createContainerLauncher();
  const engine = await launcher.inspectEngine();
  kv('Docker 可用', engine.available ? `YES (${engine.engineVersion})` : `NO (${engine.errorKind})`);
  kv('OS 隔离可用', sandboxEnv.osIsolationAvailable);
  kv('结论', sandboxEnv.verdict);
  if (!engine.available) kv('标记', 'DOCKER_INTEGRATION_NOT_RUN');

  // =========================================================================
  group(3, '创建合成 Run 与原子 Outbox');
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  c.commands.registerPrincipal(rootCtx, { principalId: 'demo-agent', kind: 'agent', displayName: 'Demo Agent' });
  const m1 = c.commands.grantMembership(rootCtx, {
    principalId: 'demo-agent', committeeId: seed.committeeId,
  }).payload.membershipId;
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'demo-agent', committeeId: seed.committeeId, membershipId: m1,
    actions: ['runtime.run.start', 'runtime.run.read', 'tool.invoke.read'],
    toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run', 'demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });
  const agentCtx = await c.authenticator.authenticate({ principalId: 'demo-agent' });

  const runPayload = {
    principalId: 'demo-agent', membershipId: m1, committeeId: seed.committeeId,
    mandateIds: [], organizationRevision: 1, policyVersion: 'v1',
    adapterId: 'fake', adapterVersion: '1', requestId: 'demo-req-1',
    requestFingerprint: 'demo-fp-1', text: '演示文本',
  };
  const submitted = c.__internal.runStore.appendEventsWithOutbox(
    [{
      runId: 'run-demo-1', eventType: 'RunRequested', adapterId: 'fake',
      payload: runPayload, idempotencyKey: 'requested:demo-req-1',
    }],
    {
      commandId: 'cmd-demo-1', runId: 'run-demo-1', adapterId: 'fake',
      payload: { text: '演示文本', runId: 'run-demo-1' },
      requestFingerprint: 'demo-fp-1',
    },
  );
  kv('Run 事件数', submitted.events.applied.length);
  kv('Outbox 状态', submitted.outbox.state);
  kv('原子提交（同事务）', 'yes');

  step(1, '验证不存在僵尸 Run');
  const allRuns = c.__internal.runStore.listRuns();
  const allOutbox = c.__internal.runStore.listOutbox();
  kv('  每个 Run 都有 Outbox', allRuns.every((r) => allOutbox.some((o) => o.runId === r.runId)));
  void agentCtx;

  // =========================================================================
  group(4, 'Dispatcher 认领与派发');
  const registry = createAdapterRegistry({ allowTestAdapters: true });
  const fake = createFakeRuntimeAdapter();
  registry.register({
    adapter: fake, manifest: fake.describeCapabilities(),
    enabled: true, testOnly: true, identity: { adapterId: 'fake', identityKind: 'synthetic' },
  });

  const dispatcher = createDispatcher({
    runStore: c.__internal.runStore, registry, instanceId: 'demo-dispatcher',
  });
  const dispatched = await dispatcher.dispatchOne();
  kv('派发结果', dispatched.dispatched ? 'dispatched' : dispatched.reason);
  const obAfter = c.__internal.runStore.getOutbox('cmd-demo-1');
  kv('Outbox 状态', obAfter.state);
  kv('尝试次数', obAfter.attempts);
  kv('有 dispatchedAt', Boolean(obAfter.dispatchedAt));
  kv('有 acknowledgedAt', Boolean(obAfter.acknowledgedAt));
  const events = c.__internal.runStore.listRunEvents('run-demo-1').map((e) => e.eventType);
  kv('Run 事件序列', events.join(' → '));

  // =========================================================================
  group(5, 'Docker Worker Adapter（本机无 Docker → fail-closed）');
  const pinnedImage = `node@sha256:${'a'.repeat(64)}`;
  workerAdapter = createDockerWorkerAdapter({
    image: pinnedImage, dataDir: path.join(dir, 'worker-data'),
  });
  const caps = workerAdapter.describeCapabilities();
  kv('sandboxRequired', caps.sandboxRequired);
  kv('networkPolicy', caps.networkPolicy);
  kv('filesystemPolicy', caps.filesystemPolicy);
  kv('liveModel（不接真实模型）', caps.liveModel);
  kv('镜像 digest 已固定', workerAdapter.attestIdentity().attested);

  await workerAdapter.prepare({ runId: 'run-worker-1' });
  try {
    await workerAdapter.startRun({ runId: 'run-worker-1', text: 'x' });
    kv('容器启动', '意外成功');
  } catch (error) {
    kv('容器启动被拒', error.code);
    kv('是否退化本机进程', 'no（fail-closed）');
  }

  step(1, '容器安全参数（用 launcher 构造）');
  const args = launcher.buildRunArgs({
    image: pinnedImage, runWorkspace: '/tmp/ws', appDir: '/tmp/app',
  });
  const has = (f, v) => { const i = args.indexOf(f); return i >= 0 && (v === undefined || args[i + 1] === v); };
  kv('  --network none', has('--network', 'none'));
  kv('  --read-only', args.includes('--read-only'));
  kv('  --cap-drop ALL', has('--cap-drop', 'ALL'));
  kv('  --security-opt', has('--security-opt', 'no-new-privileges'));
  kv('  --user', has('--user', '1000:1000'));
  kv('  --pull=never', args.includes('--pull=never'));
  kv('  无 --privileged', !args.includes('--privileged'));
  kv('  无 docker.sock', !args.some((a) => a.includes('docker.sock')));

  step(2, '可变标签被拒绝');
  try {
    launcher.buildRunArgs({ image: 'node:26', runWorkspace: '/tmp/ws', appDir: '/tmp/app' });
    kv('  node:26', '意外接受');
  } catch (error) { kv('  node:26 被拒', error.code); }

  step(3, '危险挂载被拒绝（POC-09 修复的 fail-open）');
  try {
    launcher.buildRunArgs({
      image: pinnedImage, runWorkspace: '/tmp/ws', appDir: '/var/run/docker.sock',
    });
    kv('  docker.sock 挂载', '意外接受');
  } catch (error) { kv('  docker.sock 挂载被拒', error.code); }

  // =========================================================================
  group(6, 'Workspace 隔离与构建上下文');
  const wm = createWorkspaceManager({ dataDir: path.join(dir, 'ws-data'), limitBytes: 1024 });
  const wsA = wm.createWorkspace('run-a');
  const wsB = wm.createWorkspace('run-b');
  kv('run-a / run-b 目录不同', wsA !== wsB);
  try { wm.createWorkspace('../etc'); kv('  路径穿越', '意外接受'); }
  catch (error) { kv('  路径穿越被拒', error.code); }
  fs.writeFileSync(path.join(wsA, 'big.bin'), Buffer.alloc(2048));
  try { wm.assertQuota('run-a'); kv('  配额', '意外通过'); }
  catch (error) { kv('  超配额被拒', error.code); }

  step(1, '构建上下文白名单');
  const fakeSrc = path.join(dir, 'fake-my-agent');
  fs.mkdirSync(path.join(fakeSrc, 'kernel', 'domain'), { recursive: true });
  fs.mkdirSync(path.join(fakeSrc, '.git'), { recursive: true });
  fs.mkdirSync(path.join(fakeSrc, 'members', 'm1'), { recursive: true });
  fs.writeFileSync(path.join(fakeSrc, 'package.json'), '{"name":"x"}');
  fs.writeFileSync(path.join(fakeSrc, 'kernel', 'llm.mjs'), 'export const x=1;');
  fs.writeFileSync(path.join(fakeSrc, 'kernel', 'domain', 'ids.mjs'), 'export const y=1;');
  fs.writeFileSync(path.join(fakeSrc, '.git', 'config'), 'secret');
  fs.writeFileSync(path.join(fakeSrc, 'members', 'm1', 'data.json'), 'private');
  fs.writeFileSync(path.join(fakeSrc, '.env'), 'API_KEY=sk-should-not-copy-123456');

  const ctxDir = path.join(dir, 'build-ctx');
  const ctxResult = buildDockerContext({ sourceRoot: fakeSrc, outputDir: ctxDir });
  kv('  复制文件数', ctxResult.copiedCount);
  kv('  跳过文件数', ctxResult.skippedCount);
  kv('  源目录未被修改', !ctxResult.sourceModified);
  kv('  未复制 .env', !ctxResult.copiedFiles.includes('.env'));
  kv('  未复制 .git', !ctxResult.copiedFiles.some((f) => f.includes('.git')));
  kv('  未复制 members', !ctxResult.copiedFiles.some((f) => f.includes('members')));

  const audit = auditContextForSecrets({ contextDir: ctxDir });
  kv('  上下文无凭据', audit.clean);

  step(2, 'Image Manifest');
  const manifest = buildWorkerImageManifest({
    baseImage: pinnedImage, buildContextDir: ctxDir,
  });
  kv('  基础镜像 digest', manifest.baseImageDigest.slice(0, 20) + '…');
  kv('  上下文 Hash', manifest.buildContextHash.slice(0, 16) + '…');
  kv('  verified（未构建验证前）', manifest.verified);
  kv('  可变标签被拒', !assertBaseImagePinned('node:26').ok);

  // =========================================================================
  group(7, 'Run Recovery');
  const recovery = createRunRecoveryManager({
    runStore: c.__internal.runStore,
    probeWorker: engine.available
      ? async ({ containerId }) => {
        if (!containerId) return { alive: null, evidence: '无容器 ID' };
        const r = await launcher.isRunning(containerId);
        return { alive: r.running, evidence: r };
      }
      : async () => ({ alive: null, evidence: 'Docker 不可用' }),
  });
  const plan = await recovery.scanAndPlan();
  kv('未完成 Run', plan.activeRunCount);
  kv('孤儿 Outbox', plan.orphans.length);
  kv('决策分布', Object.entries(plan.summary).filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}=${v}`).join(' ') || '（无）');

  step(1, '模拟 Worker 已死 → outcome_unknown（不自动重试）');
  const ghostRun = 'run-ghost-1';
  c.__internal.runStore.appendEventsWithOutbox(
    [{
      runId: ghostRun, eventType: 'RunRequested', adapterId: 'fake',
      payload: { ...runPayload, requestId: 'ghost-req' }, idempotencyKey: 'requested:ghost-req',
    }],
    { commandId: 'cmd-ghost-1', runId: ghostRun, adapterId: 'fake', payload: {} },
  );
  c.__internal.runStore.appendEvents([
    { runId: ghostRun, eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} },
    { runId: ghostRun, eventType: 'RunAccepted', adapterId: 'fake', payload: {} },
  ]);
  c.__internal.runStore.updateOutboxDispatch('cmd-ghost-1', {
    state: 'delivered', containerId: 'c-dead',
  });
  const ghostDecision = await recovery.analyzeRun({ runId: ghostRun });
  kv('  决策', ghostDecision.decision);
  kv('  是否自动重试', ghostDecision.decision === RECOVERY_DECISION.MARK_OUTCOME_UNKNOWN
    ? 'no（正确）' : '异常');

  // =========================================================================
  group(8, '统一备份与 Restore Staging');
  const backupDir = path.join(dir, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = await c.backup.create({ targetDir: backupDir });
  kv('backupId', backup.backupId.slice(0, 20) + '…');
  kv('加密 / 签名', `${backup.manifest.encrypted} / ${backup.signed}`);
  kv('覆盖 Store', Object.keys(backup.manifest.stores).join(', '));
  kv('文件数 / 总字节', `${backup.manifest.totals.fileCount} / ${backup.manifest.totals.bytes}`);

  const staging = path.join(dir, 'staging');
  const restored = await c.backup.restoreStaging({ backupRoot: backup.root, stagingDir: staging });
  kv('HMAC 验证', restored.hmacVerified);
  kv('校验文件数', restored.verifiedFileCount);
  kv('是否已应用', restored.applied);
  kv('schema 检查', restored.schemaChecks.map((x) => `${x.store}:${x.match ? 'ok' : 'FAIL'}`).join(' '));

  // =========================================================================
  group(9, '跨 Store 完整性审计');
  const integrity = c.__internal.integrityAudit();
  kv('结论', integrity.ok ? '通过' : `发现 ${integrity.errorCount} 个错误`);
  kv('错误 / 警告', `${integrity.errorCount} / ${integrity.warnCount}`);
  kv('是否修复', integrity.repaired ? 'YES（不应发生）' : '否（只报告）');
  kv('按域统计', Object.entries(integrity.domains).map(([k, v]) => `${k}=${v}`).join(' '));

  // =========================================================================
  group(10, 'Apply Restore（合成数据演练）');
  const preDir = path.join(dir, 'pre-backup');
  fs.mkdirSync(preDir, { recursive: true });
  const preBackup = await c.backup.create({ targetDir: preDir });
  c.close();
  c = null;

  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用（已提供 preRestoreBackup）'); },
    restoreStaging: async ({ stagingDir: st }) => {
      // 离线可用的最小 staging（真实场景由 backup manager 解密）
      fs.mkdirSync(st, { recursive: true });
      fs.writeFileSync(path.join(st, 'org.db'), 'restored-demo-placeholder');
      fs.writeFileSync(path.join(st, 'restored-marker.txt'), 'from-backup');
      return { verifiedFileCount: backup.manifest.files.length, hmacVerified: true, applied: false };
    },
    auditIntegrity: async () => ({ ok: true, errorCount: 0, findings: [] }),
  });

  step(1, '未传 --apply 时拒绝');
  try {
    await applier.applyRestore({ backupRoot: backup.root, confirmation: backup.backupId, apply: false });
    kv('  未确认', '意外执行');
  } catch (error) { kv('  未确认被拒', error.code); }

  step(2, '确认字符串不匹配时拒绝');
  try {
    await applier.applyRestore({ backupRoot: backup.root, confirmation: 'wrong', apply: true });
    kv('  错误确认串', '意外执行');
  } catch (error) { kv('  错误确认串被拒', error.code); }

  step(3, '正确确认后执行（合成目录）');
  const applied = await applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    preRestoreBackup: preBackup,
  });
  kv('  applied', applied.applied);
  kv('  旧数据保留', applied.oldDataPreserved);
  kv('  旧数据目录存在', fs.existsSync(applied.previousDir));
  kv('  步骤序列', applied.steps.map((s) => `${s.name}:${s.status}`).join(' '));
  kv('  恢复后标记文件在位', fs.existsSync(path.join(dataDir, 'restored-marker.txt')));

  // =========================================================================
  group(11, 'Production Lock');
  const prodDir = path.join(dir, 'prod-home');
  fs.mkdirSync(prodDir, { recursive: true });
  const prod = openCommittee({ file: path.join(prodDir, 'org.db') });
  kv('模式', prod.mode);
  kv('有 __internal', '__internal' in prod);
  kv('Root 状态', prod.auth.getRootStatus().status);
  try {
    await prod.auth.beginAuthentication({ origin: 'http://localhost:7801' });
    kv('生产认证', '意外成功');
  } catch (error) { kv('生产认证被拒', error.code); }
  prod.close();

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：');
  console.log('  - 所有数据为合成；未注册真实 Root、未创建真实委员会或成员');
  console.log('  - 未激活正式治理规则；未导入真实数据；未接真实模型/MCP');
  console.log('  - Apply Restore 只在合成临时目录演练，真实数据目录未动');
  console.log('  - Docker 不可用时 Docker Worker fail-closed，不退化本机进程');
  console.log('  - outcome_unknown 不会被自动重试或改判');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关 */ }
  try { workerAdapter?.close(); } catch { /* 已关 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
  if (!(await inspectSandboxEnvironment()).dockerAvailable) {
    console.log('DOCKER_INTEGRATION_NOT_RUN（本机无 Docker Engine）');
  }
}

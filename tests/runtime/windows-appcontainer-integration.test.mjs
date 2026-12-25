// Windows AppContainer Runtime 集成测试（POC-12）。
//
// 只在真实 Windows 上运行；Linux 上明确跳过（不是 PASS）。
// 需要 `npm run sandbox:windows:test` 先生成证据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createFakeObsidianCli, createFakeVault } from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { defaultEvidencePath, loadSandboxEvidence } from '../../src/runtime/sandbox/windows/sandbox-evidence.mjs';
import { loadRuntimeIntegration } from '../../src/runtime/sandbox/windows/runtime-integration-evidence.mjs';

const isWindows = process.platform === 'win32';
const evidence = isWindows ? loadSandboxEvidence() : null;
const shouldSkip = !isWindows || evidence?.status !== 'valid';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poc12-integ-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

async function setup(t, { evidencePath } = {}) {
  const dir = tmp(t);
  const vault = createFakeVault({ name: 'Vault A', files: { 'notes/a.md': '# A\n合成内容 A' } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{ sourceId: 'vault-a', vaultName: 'Vault A', displayName: 'A', accessMode: 'read_only',
        capabilities: { read: true, search: true, backlinks: true } }],
      projects: [],
    },
    windowsSandbox: {
      enabled: true,
      runRoot: path.join(dir, 'sandbox-runs'),
      providerId: 'fake-model',
      evidencePath: evidencePath ?? defaultEvidencePath(),
      timeoutMs: 60000,
    },
    modelProviders: [{
      kind: 'fake', providerId: 'fake-model', responses: [
        { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { sourceId: 'vault-a', path: 'notes/a.md' } }) },
        { text: JSON.stringify({ type: 'final', text: '任务完成：已读取 notes/a.md' }) },
      ],
    }],
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const mem = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: mem.membership_id,
    actions: [
      'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read',
      'runtime.run.inspect', 'runtime.run.cancel',
      'knowledge.source.read', 'knowledge.document.read',
    ],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  return { c, root, seed, dir };
}

test('WI1：真实 AppContainer Worker 完整执行（模型 → 工具 → Artifact）', { skip: shouldSkip ? 'Windows sandbox evidence 不可用（Linux 或未生成证据）' : false }, async (t) => {
  const { c, root, seed } = await setup(t);
  const run = await c.runtime.startRun({
    actorContext: root, runRequestId: 'wi-1', adapterId: 'controlled-worker', text: '读取 notes/a.md', riskLevel: 'low',
    metadata: { agentContext: { allowedTools: ['knowledge.read'], sessionId: 'wi-session-1', principalId: root.principalId, committeeId: seed.committeeId } },
  });
  assert.equal(run.status, 'completed');
  const artifacts = c.runtime.collectArtifacts({ actorContext: root, runId: run.runId });
  assert.equal(artifacts.length, 1);
  assert.match(artifacts[0].sha256, /^[0-9a-f]{64}$/);
  const inspect = await c.runtime.inspectRun({ actorContext: root, runId: run.runId });
  assert.equal(inspect.status, 'completed');
  const integration = loadRuntimeIntegration();
  assert.equal(integration.status, 'valid');
  assert.ok(integration.doc.runId, 'Runtime 证据必须绑定一个真实 runId');
  assert.equal(integration.doc.tokenVerified, true);
  assert.equal(integration.doc.jobVerified, true);
  assert.equal(integration.doc.workerTokenVerified, true, 'Parent Native Helper 必须独立验证 Worker Token');
  assert.equal(integration.doc.jobMembershipVerified, true, 'Parent 必须独立验证 Job 归属');
  assert.equal(integration.doc.verificationLevel, 'parent-independent-win32');
});

test('WI2：证据路径缺失 → 拒绝启动（不降级普通进程）', { skip: shouldSkip ? 'Windows sandbox evidence 不可用' : false }, async (t) => {
  const { c, root } = await setup(t, { evidencePath: path.join(os.tmpdir(), 'definitely-missing-evidence.json') });
  await assert.rejects(() => c.runtime.startRun({
    actorContext: root, runRequestId: 'wi-2', adapterId: 'controlled-worker', text: 'x', riskLevel: 'low',
  }), (e) => e.code === 'RUNTIME_PREPARE_FAILED'
    && e.cause?.code === 'RUNTIME_SANDBOX_UNAVAILABLE');
});

test('WI3：Worker 只看到 AppContainer Token 与 Job（Launcher 证明）', { skip: shouldSkip ? 'Windows sandbox evidence 不可用' : false }, async (t) => {
  const { c, root, seed } = await setup(t);
  const run = await c.runtime.startRun({
    actorContext: root, runRequestId: 'wi-3', adapterId: 'controlled-worker', text: '读取 notes/a.md', riskLevel: 'low',
    metadata: { agentContext: { allowedTools: ['knowledge.read'], sessionId: 'wi-session-3', principalId: root.principalId, committeeId: seed.committeeId } },
  });
  const record = c.__internal.adapterRegistry.get('controlled-worker').adapter.__runsForTests().get(run.runId);
  assert.equal(record.launcherProof.appContainer, true);
  assert.equal(record.launcherProof.inJob, true);
  assert.equal(record.launcherProof.jobAssigned, true);
});

test('WI4：Worker Workspace 内的伪造 start-record 不能冒充可信启动证明', { skip: shouldSkip ? 'Windows sandbox evidence 不可用' : false }, async (t) => {
  const { createWindowsAppContainerSandboxProvider } = await import('../../src/runtime/sandbox/providers/windows-appcontainer-sandbox-provider.mjs');
  const dir = tmp(t);
  const provider = createWindowsAppContainerSandboxProvider({ runRoot: path.join(dir, 'runs'), evidencePath: defaultEvidencePath() });
  const prepared = await provider.prepareSandbox({ runId: 'run-tamper-1', nonce: 'nonce-real' });
  // 证明文件必须在 Workspace 外；Worker 只能写 Workspace
  assert.equal(prepared.proofPath.startsWith(path.join(dir, 'runs') + path.sep), true);
  assert.equal(path.relative(path.dirname(prepared.workspace), prepared.proofPath).startsWith('..'), false);
  assert.equal(path.resolve(prepared.proofPath).startsWith(path.resolve(prepared.workspace) + path.sep), false);
  fs.writeFileSync(path.join(prepared.workspace, 'start-record.json'), JSON.stringify({
    runId: 'run-tamper-1', nonce: 'nonce-real', appContainer: true, inJob: true, jobAssigned: true,
  }));
  fs.writeFileSync(prepared.proofPath, JSON.stringify({
    runId: 'run-tamper-1', nonce: 'wrong-nonce', appContainer: true, inJob: true, jobAssigned: true,
  }));
  await assert.rejects(() => provider.verifyStartRecord({ sandboxId: prepared.sandboxId, timeoutMs: 1000 }), /nonce/);
  await provider.close();
});

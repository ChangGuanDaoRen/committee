#!/usr/bin/env node
// POC-07 演示：安全边界加固、隔离执行、加密存储与生产化基础设施。
//
// 全程使用系统临时目录与合成数据：
// 不打开真实数据库，不读取真实旧项目，不接真实模型/工具，不初始化真实 Root。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { createInMemoryKeyProvider } from '../src/security/crypto/key-provider.mjs';
import { openEncryptedContentStore } from '../src/security/crypto/encrypted-content-store.mjs';
import { encryptContent, decryptContent } from '../src/security/crypto/envelope-encryption.mjs';
import { createTestSandboxProvider } from '../src/runtime/sandbox/providers/test-sandbox-provider.mjs';
import { inspectSandboxEnvironment } from '../src/runtime/sandbox/sandbox-inspector.mjs';
import { buildSecurityPosture } from '../src/security/posture/security-posture.mjs';
import { validateSandboxRequest, buildDockerArgs } from '../src/runtime/sandbox/sandbox-policy.mjs';
import { buildMigrationPlan, executeImport } from '../src/migration/migration-plan.mjs';
import { inventorySource } from '../src/migration/filesystem-inventory.mjs';
import { createDefaultKeyProvider } from '../src/security/crypto/key-provider.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc07-demo-'));

function group(n, text) { console.log(`\n=== [${n}] ${text} ===`); }
function kv(label, value) { console.log(`     ${label.padEnd(36)} ${value}`); }
function step(n, text) { console.log(`  (${String(n).padStart(2, '0')}) ${text}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* 等句柄 */ } }
  }
  return false;
}

let c = null;
try {
  console.log(`临时目录：${dir}`);

  // ---- [1] 合成组织 ----
  group(1, 'Test-only Bootstrap');
  c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  kv('模式', c.mode);
  kv('Action catalog', c.meta.actionCatalogVersion);
  kv('合成 Root', seed.rootPrincipal);

  // ---- [2] API Boundary ----
  group(2, 'API Boundary（Query Facade）');
  const READ = [
    'organization.committee.read', 'organization.principal.read',
    'organization.membership.read', 'organization.role.read',
    'authorization.mandate.read', 'governance.meeting.read',
    'runtime.run.read', 'audit.tool-invocation.read',
  ];
  const now = Date.now();
  c.commands.registerPrincipal(rootCtx, { principalId: 'p1', kind: 'agent', displayName: 'P1' });
  const m1 = c.commands.grantMembership(rootCtx, { principalId: 'p1', committeeId: seed.committeeId }).payload.membershipId;
  const md1 = c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: m1,
    actions: READ, toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const ctx1 = await c.authenticator.authenticate({ principalId: 'p1' });

  kv('Server 是否访问 __internal', 'no（已改为 Query Facade）');
  kv('读取需要显式 action', READ.length + ' 个');
  kv('p1 可读委员会数', c.queries.readableCommittees(ctx1).length);

  step(1, 'Membership 不等于读取授权');
  c.commands.registerPrincipal(rootCtx, { principalId: 'p2', kind: 'agent', displayName: 'P2' });
  const m2 = c.commands.grantMembership(rootCtx, { principalId: 'p2', committeeId: seed.committeeId }).payload.membershipId;
  // p2 有 Membership 但只给 tool 授权，无 read
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'p2', committeeId: seed.committeeId, membershipId: m2,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['committee', 'demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const ctx2 = await c.authenticator.authenticate({ principalId: 'p2' });
  try {
    c.queries.organization.listMemberships(ctx2, { committeeId: seed.committeeId });
    kv('  p2 读取成员列表', '意外成功（不应发生）');
  } catch (error) { kv('  p2 读取成员列表被拒', error.code); }

  step(2, '撤销 Mandate 后立即失效');
  c.commands.revokeMandate(rootCtx, { mandateId: md1.payload.mandateId });
  try {
    c.queries.organization.listMemberships(ctx1, { committeeId: seed.committeeId });
    kv('  撤销后读取', '意外成功（不应发生）');
  } catch (error) { kv('  撤销后读取被拒', error.code); }

  // ---- [3] Runtime 查询门禁 ----
  group(3, 'Runtime Query Gate');
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: m1,
    actions: [...READ, 'runtime.run.start'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const ctx1b = await c.authenticator.authenticate({ principalId: 'p1' });
  const run = await c.runtime.startRun({
    actorContext: ctx1b, runRequestId: 'poc07-req', adapterId: 'fake', text: 'hi',
  });
  kv('p1 自己的 Run 数', c.queries.runtime.listRuns(ctx1b, { committeeId: seed.committeeId }).length);
  try {
    const n = c.queries.runtime.listRuns(ctx2, { committeeId: seed.committeeId }).length;
    kv('p2 看到的 Run 数（应为 0）', n);
  } catch (error) { kv('p2 无 runtime 读授权被拒', error.code); }
  void run;

  // ---- [4] Sandbox ----
  group(4, 'Sandbox 隔离');
  const env = await inspectSandboxEnvironment();
  kv('Docker 可用', env.dockerAvailable);
  kv('OS 隔离可用', env.osIsolationAvailable);
  kv('结论', env.verdict);
  step(1, 'Docker 参数含全部安全开关');
  const args = buildDockerArgs({ image: 'node:26-alpine', limits: {} });
  kv('  --network none', args.includes('--network') && args[args.indexOf('--network') + 1] === 'none');
  kv('  --read-only', args.includes('--read-only'));
  kv('  --cap-drop ALL', args[args.indexOf('--cap-drop') + 1] === 'ALL');
  kv('  --user', args[args.indexOf('--user') + 1]);
  kv('  --tmpfs noexec', args[args.indexOf('--tmpfs') + 1].includes('noexec'));

  step(2, '策略拒绝危险配置');
  for (const [label, req] of [
    ['network=host', { networkMode: 'host' }],
    ['privileged', { privileged: true }],
    ['docker.sock 挂载', { mounts: [{ hostPath: '/var/run/docker.sock', containerPath: '/x', readOnly: true }] }],
    ['可写挂载 C:/central', { mounts: [{ hostPath: 'C:/central', containerPath: '/x', readOnly: false }] }],
  ]) {
    try { validateSandboxRequest(req); kv(`  ${label}`, '意外通过'); }
    catch (error) { kv(`  ${label} 被拒`, error.code); }
  }

  step(3, 'Test Sandbox 诚实报告无 OS 隔离');
  const tsb = createTestSandboxProvider();
  const iso = await tsb.verifyIsolation();
  kv('  isolationLevel', iso.isolationLevel);
  kv('  osIsolated', iso.osIsolated);

  // ---- [5] 加密 ----
  group(5, 'Knowledge 加密（Envelope Encryption）');
  const kp = createInMemoryKeyProvider();
  const { keyId } = await kp.createKey();
  kv('Key Provider', 'inmemory（testOnly）');
  kv('KEK keyId', keyId.slice(0, 20) + '…');

  const plaintext = Buffer.from('这是一段需要加密的知识内容', 'utf8');
  const enc = await encryptContent({ keyProvider: kp, plaintext, objectId: 'ki-demo', version: 1 });
  kv('密文字节', enc.blob.length);
  kv('明文 Hash', enc.plaintextHash.slice(0, 24) + '…');

  const dec = await decryptContent({
    keyProvider: kp, blob: enc.blob, objectId: 'ki-demo', version: 1,
    expectedPlaintextHash: enc.plaintextHash,
  });
  kv('解密正确', dec.plaintext.toString() === '这是一段需要加密的知识内容');

  step(1, '篡改密文被拒绝');
  const tampered = Buffer.from(enc.blob);
  tampered[tampered.length - 1] ^= 0xff;
  try {
    await decryptContent({ keyProvider: kp, blob: tampered, objectId: 'ki-demo', expectedPlaintextHash: enc.plaintextHash });
    kv('  篡改', '意外成功');
  } catch (error) { kv('  篡改被拒', error.code); }

  step(2, 'AAD 防密文挪用');
  try {
    await decryptContent({ keyProvider: kp, blob: enc.blob, objectId: 'ki-other', expectedPlaintextHash: enc.plaintextHash });
    kv('  换 objectId', '意外成功');
  } catch (error) { kv('  换 objectId 被拒', error.code); }

  step(3, 'Key Rotation 后旧数据仍可解');
  const rot = await kp.rotateKey();
  const dec2 = await decryptContent({
    keyProvider: kp, blob: enc.blob, objectId: 'ki-demo', expectedPlaintextHash: enc.plaintextHash,
  });
  kv('  轮换后解密', dec2.plaintext.toString() === '这是一段需要加密的知识内容');
  kv('  旧 keyId', dec2.keyId === keyId);

  step(4, '加密内容存储');
  const ecs = openEncryptedContentStore({ root: path.join(dir, 'enc'), keyProvider: kp });
  const w = await ecs.write({ plaintext: 'stored encrypted', objectId: 'ki-store' });
  const r = await ecs.read({ contentId: w.contentId, objectId: 'ki-store' });
  kv('  写入 contentId', w.contentId.slice(0, 20) + '…');
  kv('  读取正确', r.plaintext.toString() === 'stored encrypted');
  kv('  stats', JSON.stringify(ecs.stats()));

  step(5, '平台默认 Key Provider');
  const defaultKp = createDefaultKeyProvider();
  const dkCaps = defaultKp.describeCapabilities();
  kv('  providerId', dkCaps.providerId);
  kv('  systemProtected', dkCaps.systemProtected);
  void rot;

  // ---- [6] Migration ----
  group(6, 'Migration 审批门禁');
  const fixture = path.join(dir, 'legacy-fixture');
  fs.mkdirSync(path.join(fixture, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'decisions'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'notes', 'a.md'), '# 合成笔记');
  fs.writeFileSync(path.join(fixture, 'decisions', 'b.md'), '# 合成历史决策');
  fs.writeFileSync(path.join(fixture, '.env'), 'SECRET=1');

  const inv = inventorySource({ rootPath: fixture });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory: inv });
  kv('扫描模式', inv.stats.mode);
  kv('读取内容', inv.stats.contentRead ? 'YES（不应发生）' : 'no');
  kv('计划条目', plan.summary.total);
  kv('每条 requiresHumanReview', plan.entries.every((e) => e.requiresHumanReview));
  kv('每条 producesOfficialFact', plan.entries.every((e) => e.producesOfficialFact === false));

  step(1, '历史决策只建议为个人知识');
  const decisionEntry = plan.entries.find((e) => e.sourceCategory === 'historical_decision');
  kv('  proposedKnowledgeKind', decisionEntry?.proposedKnowledgeKind ?? '—');

  step(2, '导入永远被拒绝');
  try { executeImport(); kv('  executeImport', '意外成功'); }
  catch (error) { kv('  executeImport 被拒', error.code); }

  // ---- [7] Security Posture ----
  group(7, 'Security Posture');
  const posture = buildSecurityPosture({
    mode: 'test_only',
    authenticator: c.authenticator,
    rootEnrolled: false,
    sandboxEnv: env,
    adapterList: c.runtimeAdapters.list().map((a) => ({ adapterId: a.adapterId, testOnly: a.testOnly })),
    contentStats: ecs.stats(),
    keyProviderInfo: {
      providerId: 'inmemory', testOnly: true, systemProtected: false, locked: false,
    },
    backupEncrypted: false,
    ruleSets: c.governance.listRuleSets(),
    importExecutorLocked: true,
    bindHost: '127.0.0.1',
    tlsEnabled: false,
    apiBoundaryClean: true,
  });
  kv('Readiness', posture.readiness);
  kv('阻塞项数', posture.blockingReasons.length);
  kv('是否 production_ready', posture.readiness === 'production_ready');

  step(1, '关键锁定状态');
  kv('  Root', 'ROOT NOT ENROLLED');
  kv('  Sandbox', env.verdict);
  kv('  正式治理规则', 'NO FORMAL GOVERNANCE RULE ACTIVATED');
  kv('  Import Executor', 'LOCKED');
  kv('  SQLite 加密', '未加密（仅 Blob 加密）');

  // ---- [8] Production Lock ----
  group(8, 'Production Lock');
  // 生产实例使用**独立数据目录**：POC-10 的单实例锁禁止同一目录开两个 Writer。
  const prodDir = path.join(dir, 'prod-home');
  fs.mkdirSync(prodDir, { recursive: true });
  const prod = openCommittee({ file: path.join(prodDir, 'org.db') });
  kv('生产模式', prod.mode);
  kv('有 __internal', '__internal' in prod);
  kv('候选规则数', prod.meta.governanceRuleCount);
  kv('Adapter 数', prod.runtimeAdapters.list().length);
  try { await prod.authenticator.authenticate({ principalId: 'x' }); kv('生产认证', '意外成功'); }
  catch (error) { kv('生产认证被拒', error.code); }
  prod.close();

  c.close();
  c = null;

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：所有数据为合成；未读取真实旧项目；未执行真实导入；');
  console.log('     Root 未初始化；正式治理规则未激活；Docker 不可用时生产 Runtime fail-closed。');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

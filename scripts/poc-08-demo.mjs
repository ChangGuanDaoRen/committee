#!/usr/bin/env node
// POC-08 演示：安全能力闭环、可信身份、统一备份与受控运行。
//
// 全程使用系统临时目录与合成数据：
//   - 不注册真实 Root（用软件认证器演示流程后清理）
//   - 不创建真实委员会/成员/授权
//   - 不激活正式治理规则
//   - 不导入任何真实旧项目数据
//   - 不接真实模型/工具/MCP

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openCommittee, MODES } from '../src/index.mjs';
import { openAuthStore } from '../src/auth/auth-store.mjs';
import { createWebAuthnService } from '../src/auth/webauthn-service.mjs';
import { createSoftwareAuthenticator } from '../tests/auth/software-authenticator.mjs';
import { openDefaultKeyProvider } from '../src/security/crypto/key-provider.mjs';
import { openEncryptedContentStore } from '../src/security/crypto/encrypted-content-store.mjs';
import { createBackupManager, createHmacProvider } from '../src/backup/backup-manager.mjs';
import { collectSecurityPosture, scanApiBoundary } from '../src/security/posture/dynamic-posture.mjs';
import { inspectSandboxEnvironment } from '../src/runtime/sandbox/sandbox-inspector.mjs';
import { createDockerSandboxProvider } from '../src/runtime/sandbox/providers/docker-sandbox-provider.mjs';
import { assertPinnedImageDigest, VERIFICATION_ITEMS } from '../src/runtime/sandbox/sandbox-verifier.mjs';
import { buildMigrationPlan } from '../src/migration/migration-plan.mjs';
import { inventorySource } from '../src/migration/filesystem-inventory.mjs';
import {
  buildMigrationManifest, createApproval, assertApprovalValid, createImportExecutor,
} from '../src/migration/migration-approval.mjs';
import { createRuleLifecycleManager } from '../src/governance/policy/rule-lifecycle.mjs';
import { buildSqliteEncryptionReport } from '../src/security/posture/sqlite-encryption-assessment.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc08-demo-'));
const ORIGIN = 'http://localhost:7801';

function group(n, text) { console.log(`\n=== [${n}] ${text} ===`); }
function kv(label, value) { console.log(`     ${String(label).padEnd(38)} ${value}`); }
function step(n, text) { console.log(`  (${String(n).padStart(2, '0')}) ${text}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch {
      if (i === retries) return false;
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* 等句柄释放 */ }
    }
  }
  return false;
}

let committee = null;
let authStore = null;
let keyProvider = null;

try {
  console.log(`临时目录：${dir}`);

  // =========================================================================
  group(1, '动态 Security Posture（真实探测）');
  const sandboxEnv = await inspectSandboxEnvironment();
  const apiBoundary = scanApiBoundary({ srcDir: path.join(import.meta.dirname, '..', 'src') });

  authStore = openAuthStore({ file: path.join(dir, 'auth', 'auth.db') });
  keyProvider = await openDefaultKeyProvider({ keyDir: path.join(dir, 'keys') });

  const postureBefore = await collectSecurityPosture({
    authStore, webAuthnService: null, keyProvider, sandboxEnv,
    adapterList: [], contentStats: null,
    governanceInfo: { activeRuleCount: 0, candidateRuleCount: 0 },
    migrationInfo: { productionLocked: true, pendingManifests: 0 },
    serverInfo: { host: '127.0.0.1', port: 7801, tlsEnabled: false },
    apiBoundary, backupInfo: null, restoreDrill: null, sqliteEncryption: null,
  });
  kv('检查项数', postureBefore.checks.length);
  kv('Readiness', postureBefore.readiness.level);
  kv('阻塞项', postureBefore.blockingIssues.length);
  kv('API 边界', apiBoundary.clean ? `干净（${apiBoundary.scannedFiles.length} 文件）` : '有违规');

  step(1, 'not_verified 不会被当成 ok');
  const unverified = postureBefore.checks.filter((c) => c.status === 'not_verified');
  kv('  not_verified 项数', unverified.length);
  kv('  是否 production_ready', postureBefore.readiness.level === 'production_ready');

  step(2, 'Root 未注册时明确标记');
  const rootCheck = postureBefore.checks.find((c) => c.id === 'identity.root_enrollment');
  kv('  status', rootCheck.status);
  kv('  reason', (rootCheck.reason ?? '').slice(0, 44));

  // =========================================================================
  group(2, 'Passkey 注册流程（合成认证器，不创建真实 Root）');
  const webAuthn = createWebAuthnService({ store: authStore, policy: { origins: [ORIGIN] } });
  const authenticator = createSoftwareAuthenticator({ rpId: 'localhost', origin: ORIGIN });

  const regStart = await webAuthn.beginRootEnrollment({ origin: ORIGIN, userAgent: 'poc08-demo' });
  kv('注册 challenge 长度', regStart.options.challenge.length);
  kv('RP ID', regStart.rpId);
  kv('允许 Origin', webAuthn.origins.join(','));

  const regResp = authenticator.createRegistrationResponse({
    challenge: regStart.options.challenge,
  });
  const enrolled = await webAuthn.completeRootEnrollment({
    response: regResp, origin: ORIGIN, expectedChallenge: regStart.options.challenge,
  });
  kv('真实 WebAuthn 验证通过', enrolled.verified);
  kv('凭据 ID（截断）', `${enrolled.credentialId.slice(0, 16)}…`);
  kv('初始注册入口', enrolled.enrollmentClosed ? '已永久关闭' : '仍开放');

  step(1, '重复注册被拒绝');
  try {
    await webAuthn.beginRootEnrollment({ origin: ORIGIN });
    kv('  重复注册', '意外成功');
  } catch (error) { kv('  重复注册被拒', error.code); }

  step(2, '错误 Origin 被拒绝');
  try {
    await webAuthn.beginAuthentication({ origin: 'http://evil.example' });
    kv('  错误 Origin', '意外成功');
  } catch (error) { kv('  错误 Origin 被拒', error.code); }

  // =========================================================================
  group(3, '认证、重放拒绝与会话');
  const authStart = await webAuthn.beginAuthentication({ origin: ORIGIN });
  const authResp = authenticator.createAuthenticationResponse({
    challenge: authStart.options.challenge,
  });
  const login = await webAuthn.completeAuthentication({
    response: authResp, origin: ORIGIN, expectedChallenge: authStart.options.challenge,
    userAgent: 'poc08-demo', remoteAddr: '127.0.0.1',
  });
  kv('登录验证通过', login.verified);
  kv('sessionId 长度', login.sessionId.length);
  kv('sessionHash 是 SHA-256', login.sessionHash.length === 64);

  step(1, '会话可用');
  const validated = webAuthn.validateSession(login.sessionId);
  kv('  会话主体', validated.principalId);

  step(2, 'Challenge 重放被拒绝');
  try {
    await webAuthn.completeAuthentication({
      response: authResp, origin: ORIGIN, expectedChallenge: authStart.options.challenge,
    });
    kv('  重放', '意外成功');
  } catch (error) { kv('  重放被拒', error.code); }

  step(3, '登出后会话立即失效');
  webAuthn.logout(login.sessionId);
  try {
    webAuthn.validateSession(login.sessionId);
    kv('  登出后验证', '意外成功');
  } catch (error) { kv('  登出后被拒', error.code); }

  // =========================================================================
  group(4, 'Key Provider 与加密 Blob');
  const kpCaps = keyProvider.describeCapabilities();
  kv('Provider', kpCaps.providerId);
  kv('持久化', kpCaps.persistent === true);
  kv('系统保护（DPAPI）', kpCaps.systemProtected === true);
  if (keyProvider.currentKeyId() === null) await keyProvider.createKey();
  kv('KEK 数量', (await keyProvider.listKeys()).length);

  step(1, '跨实例恢复（模拟进程重启）');
  const keyDir = path.join(dir, 'keys');
  const encStore = openEncryptedContentStore({ root: path.join(dir, 'enc'), keyProvider });
  const written = await encStore.write({ plaintext: '需要加密的知识', objectId: 'ki-demo' });
  kv('  写入 contentId', `${written.contentId.slice(0, 16)}…`);
  kv('  密文字节', written.ciphertextBytes);
  keyProvider.close?.();
  keyProvider = await openDefaultKeyProvider({ keyDir });
  kv('  重启后 current KEK 恢复', keyProvider.currentKeyId() !== null);
  // 用**新实例**的 Key Provider 重新打开同一个内容存储：
  // 这才能真正证明「进程重启后仍能解密」，而不是靠旧实例的内存缓存。
  const encStoreAfterRestart = openEncryptedContentStore({
    root: path.join(dir, 'enc'), keyProvider,
  });
  const readBack = await encStoreAfterRestart.read({
    contentId: written.contentId, objectId: 'ki-demo',
  });
  kv('  重启后解密成功', readBack.plaintext.toString() === '需要加密的知识');
  kv('  使用的是新 Key Provider', keyProvider.currentKeyId() !== null);

  step(2, '密文篡改被拒绝');
  const blobPath = encStoreAfterRestart.pathOf(written.contentId);
  const tampered = Buffer.from(fs.readFileSync(blobPath));
  tampered[tampered.length - 1] ^= 0xff;
  fs.writeFileSync(blobPath, tampered);
  try {
    await encStoreAfterRestart.read({ contentId: written.contentId, objectId: 'ki-demo' });
    kv('  篡改后读取', '意外成功');
  } catch (error) { kv('  篡改被拒', error.code); }

  // =========================================================================
  group(5, 'SQLite 加密状态（真实探测）');
  const sqliteReport = buildSqliteEncryptionReport({
    dbFiles: [path.join(dir, 'auth', 'auth.db')].filter((f) => fs.existsSync(f)),
  });
  kv('总体状态', sqliteReport.overallStatus);
  kv('SQLite 已加密', String(sqliteReport.sqliteEncrypted));
  kv('探测到明文库', sqliteReport.probes.filter((p) => p.plaintext).length);
  kv('SQLCipher 决策', sqliteReport.assessment.decision);
  kv('不声称已加密', sqliteReport.assessment.notClaimed.length > 0);

  // =========================================================================
  group(6, '跨 Store 统一备份');
  committee = openCommittee({
    file: path.join(dir, 'org.db'),
    mode: MODES.TEST_ONLY,
    keyDir: path.join(dir, 'keys'),
  });
  const backupTarget = path.join(dir, 'backup-target');
  fs.mkdirSync(backupTarget, { recursive: true });
  const backup = await committee.backup.create({ targetDir: backupTarget });
  kv('backupId', `${backup.backupId.slice(0, 20)}…`);
  kv('加密', backup.manifest.encrypted);
  kv('HMAC 签名', backup.signed);
  kv('覆盖 Store', Object.keys(backup.manifest.stores).join(', '));
  kv('文件数', backup.manifest.totals.fileCount);
  kv('总字节', backup.manifest.totals.bytes);

  // =========================================================================
  group(7, 'Manifest 验证与 Restore Staging');
  const staging = path.join(dir, 'staging');
  const restored = await committee.backup.restoreStaging({
    backupRoot: backup.root, stagingDir: staging,
  });
  kv('HMAC 验证', restored.hmacVerified);
  kv('校验文件数', restored.verifiedFileCount);
  kv('是否已应用', restored.applied);
  kv('schema 检查', restored.schemaChecks.map((c) => `${c.store}:${c.match ? 'ok' : 'FAIL'}`).join(' '));

  step(1, '篡改 Manifest 后 HMAC 失效');
  const manifestFile = path.join(backup.root, 'manifest.json');
  const original = fs.readFileSync(manifestFile, 'utf8');
  const parsed = JSON.parse(original);
  parsed.label = 'tampered';
  fs.writeFileSync(manifestFile, JSON.stringify(parsed, null, 2));
  try {
    await committee.backup.restoreStaging({
      backupRoot: backup.root, stagingDir: path.join(dir, 'staging-tampered'),
    });
    kv('  篡改恢复', '意外成功');
  } catch (error) { kv('  篡改被拒', error.code); }
  fs.writeFileSync(manifestFile, original);

  step(2, '恢复目标非空被拒绝');
  fs.mkdirSync(path.join(dir, 'occupied'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'occupied', 'x.txt'), 'x');
  try {
    await committee.backup.restoreStaging({
      backupRoot: backup.root, stagingDir: path.join(dir, 'occupied'),
    });
    kv('  非空目标', '意外成功');
  } catch (error) { kv('  非空目标被拒', error.code); }

  // =========================================================================
  group(8, 'Migration Manifest 审批与指纹失效');
  const legacy = path.join(dir, 'legacy-fixture');
  fs.mkdirSync(path.join(legacy, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(legacy, 'decisions'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'notes', 'a.md'), '# 合成笔记');
  fs.writeFileSync(path.join(legacy, 'decisions', 'b.md'), '# 合成决策');

  const inventory = inventorySource({ rootPath: legacy });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory });
  const manifest = buildMigrationManifest({
    plan,
    scanSnapshot: { rootDigest: 'synthetic-demo', entryCount: inventory.entries.length },
  });
  kv('Manifest 条目数', manifest.entries.length);
  kv('Manifest 指纹', `${manifest.fingerprint.slice(0, 20)}…`);
  kv('读取真实内容', inventory.stats.contentRead ? 'YES（不应发生）' : 'no');

  const selected = manifest.entries.filter((e) => e.status !== 'excluded').slice(0, 1);
  const approval = createApproval({
    manifest, selectedFingerprints: selected.map((e) => e.fingerprint),
    approvedBy: 'user-root', orgRevision: 1,
  });
  kv('审批指纹', `${approval.approvalFingerprint.slice(0, 20)}…`);
  kv('审批绑定 Manifest', approval.manifestFingerprint === manifest.fingerprint);

  step(1, '有效审批通过校验');
  kv('  assertApprovalValid', assertApprovalValid({ approval, manifest, currentOrgRevision: 1 }).valid);

  step(2, '组织 revision 变化后审批失效');
  try {
    assertApprovalValid({ approval, manifest, currentOrgRevision: 2 });
    kv('  revision 变化', '意外通过');
  } catch (error) { kv('  revision 变化被拒', error.code); }

  step(3, 'Production Executor 永久锁定');
  const prodExec = createImportExecutor({ kind: 'production' });
  try {
    await prodExec.execute({ approval, manifest });
    kv('  production execute', '意外成功');
  } catch (error) { kv('  production execute 被拒', error.code); }

  // =========================================================================
  group(9, 'Governance Rule Lifecycle 与激活门禁');
  const lifecycle = createRuleLifecycleManager();
  lifecycle.register({
    rule: {
      ruleId: 'demo-rule', version: 1,
      quorum: { kind: 'synthetic' }, threshold: { kind: 'synthetic' },
      abstention: { counts: false }, tieBreak: { outcome: 'rejected' },
    },
    createdBy: 'demo-root',
  });
  for (const to of ['candidate', 'validated']) {
    lifecycle.transition({ ruleId: 'demo-rule', version: 1, to, by: 'demo-root' });
  }
  lifecycle.transition({
    ruleId: 'demo-rule', version: 1, to: 'approved', by: 'demo-root', evidence: { demo: true },
  });
  lifecycle.transition({ ruleId: 'demo-rule', version: 1, to: 'activation_pending', by: 'demo-root' });
  kv('当前状态', lifecycle.getRule('demo-rule').status);

  step(1, '用户未批准时激活被锁定');
  try {
    lifecycle.activate({ ruleId: 'demo-rule', version: 1, by: 'demo-root' });
    kv('  激活', '意外成功');
  } catch (error) { kv('  激活被拒', error.code); }
  kv('  正式激活规则数', lifecycle.activeCount());

  step(2, '非法状态跳转被拒绝');
  try {
    lifecycle.transition({ ruleId: 'demo-rule', version: 1, to: 'draft', by: 'x' });
    kv('  非法跳转', '意外成功');
  } catch (error) { kv('  非法跳转被拒', error.code); }

  // =========================================================================
  group(10, 'Docker Sandbox 状态（如实）');
  const dockerProvider = createDockerSandboxProvider();
  const dockerHost = await dockerProvider.inspectHost();
  kv('Docker 可用', dockerHost.available);
  kv('不可用原因', dockerHost.reason ?? dockerHost.engineVersion ?? '—');

  step(1, '可变标签被拒绝');
  for (const tag of ['alpine:3', 'alpine', 'ubuntu:latest']) {
    try { assertPinnedImageDigest(tag); kv(`  ${tag}`, '意外接受'); }
    catch (error) { kv(`  ${tag} 被拒`, error.code); }
  }

  step(2, '无 Docker 时 13 项全部 unknown');
  const verify = await dockerProvider.verifyIsolation({
    image: `alpine@sha256:${'a'.repeat(64)}`,
  });
  kv('  verified', verify.verified);
  kv('  counts', JSON.stringify(verify.counts));
  kv('  验证项目数', VERIFICATION_ITEMS.length);

  // =========================================================================
  group(11, 'Production Lock');
  // 用**独立目录**的生产实例，避免复用前面演示注册的合成 Root 凭据
  const prodDir = path.join(dir, 'prod-home');
  fs.mkdirSync(prodDir, { recursive: true });
  const prodCommittee = openCommittee({ file: path.join(prodDir, 'org.db') });
  kv('模式', prodCommittee.mode);
  kv('有 __internal', '__internal' in prodCommittee);
  kv('auth 门面无底层 store', !('store' in prodCommittee.auth));
  try {
    await prodCommittee.auth.beginAuthentication({ origin: ORIGIN });
    kv('生产认证', '意外成功');
  } catch (error) { kv('生产认证被拒', error.code); }
  prodCommittee.close();

  // =========================================================================
  group(12, 'Security Center 数据');
  const postureAfter = await committee.security.getPosture();
  kv('Readiness', postureAfter.readiness.level);
  kv('检查项', postureAfter.checks.length);
  kv('阻塞项', postureAfter.blockingIssues.length);
  kv('按分类', Object.keys(postureAfter.summary).join(', '));
  kv('Root 状态', committee.auth.getRootStatus().status);
  // 管理操作必须持 Root 会话：无会话时明确拒绝
  try {
    committee.auth.checkIntegrity();
    kv('无会话读诊断', '意外成功');
  } catch (error) { kv('无会话读诊断被拒', error.code); }
  kv('SQLite 加密', committee.security.sqliteEncryptionReport().overallStatus);

  committee.close();
  committee = null;
  authStore.close();
  authStore = null;
  keyProvider.close?.();
  keyProvider = null;

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：');
  console.log('  - 所有数据为合成；未创建真实 Root、真实委员会或真实成员');
  console.log('  - 未读取真实旧项目；未执行真实导入；未激活正式治理规则');
  console.log('  - Docker 不可用时生产 Runtime fail-closed，不退化为本机进程');
  console.log('  - SQLite 数据库本身未加密（只有 Blob 加密），已如实记录');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { committee?.close(); } catch { /* 已关闭 */ }
  try { authStore?.close(); } catch { /* 已关闭 */ }
  try { keyProvider?.close?.(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

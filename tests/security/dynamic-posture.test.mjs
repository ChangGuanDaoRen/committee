// 动态 Security Posture 测试（POC-08）。
//
// 核心：证明 not_verified 不会被当成 ok，且 readiness 不因测试通过而虚高。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectSecurityPosture, computeReadinessFromChecks, scanApiBoundary,
  POSTURE_STATUS, POSTURE_READINESS, POSTURE_CATEGORY, summarize,
} from '../../src/security/posture/dynamic-posture.mjs';
import { openAuthStore } from '../../src/auth/auth-store.mjs';
import { createInMemoryKeyProvider } from '../../src/security/crypto/key-provider.mjs';
import {
  probeSqliteEncryption, buildSqliteEncryptionReport, SQLCIPHER_ASSESSMENT,
} from '../../src/security/posture/sqlite-encryption-assessment.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 每项必须有 id/status/blocking/evidence/checkedAt。 */
function assertShape(checks) {
  for (const c of checks) {
    assert.ok(typeof c.id === 'string' && c.id.length > 0, 'id 必填');
    assert.ok(Object.values(POSTURE_STATUS).includes(c.status), `非法状态 ${c.status}`);
    assert.equal(typeof c.blocking, 'boolean');
    assert.ok('evidence' in c);
    assert.ok(typeof c.checkedAt === 'string');
    assert.ok(Object.values(POSTURE_CATEGORY).includes(c.category));
  }
}

// ---- 空环境：全部如实 not_verified ----

test('DP1：无任何配置时全部 not_verified，不谎报 ok', async () => {
  const p = await collectSecurityPosture({});
  assertShape(p.checks);
  const identityChecks = p.checks.filter((c) => c.category === POSTURE_CATEGORY.IDENTITY);
  assert.ok(identityChecks.length >= 3);
  for (const c of identityChecks) {
    assert.equal(c.status, POSTURE_STATUS.NOT_VERIFIED, `${c.id} 不应是 ${c.status}`);
  }
  assert.notEqual(p.readiness.level, POSTURE_READINESS.PRODUCTION_READY);
});

test('DP2：无 Docker 时执行隔离为 not_verified 且说明原因', async () => {
  const p = await collectSecurityPosture({
    sandboxEnv: {
      osIsolationAvailable: false, dockerAvailable: false,
      dockerErrorKind: 'not_installed', verdict: 'os-isolation-unavailable',
    },
  });
  const c = p.checks.find((x) => x.id === 'execution.docker_isolation');
  assert.equal(c.status, POSTURE_STATUS.NOT_VERIFIED);
  assert.equal(c.blocking, true);
  assert.ok(c.reason.includes('DOCKER_INTEGRATION_NOT_RUN'));
});

test('DP3：Docker 可用但隔离失败时为 fail', async () => {
  const p = await collectSecurityPosture({
    sandboxEnv: {
      osIsolationAvailable: false, dockerAvailable: true,
      verdict: 'os-isolation-failed', dockerIsolation: { verified: false },
    },
  });
  const c = p.checks.find((x) => x.id === 'execution.docker_isolation');
  assert.equal(c.status, POSTURE_STATUS.FAIL);
});

// ---- Auth Store 真实接入 ----

test('DP4：真实 Auth Store 未注册 Root 时为 locked', async (t) => {
  const dir = tmpDir(t, 'committee-dp4-');
  const authStore = openAuthStore({ file: path.join(dir, 'auth.db') });
  t.after(() => { try { authStore.close(); } catch { /* 已关 */ } });

  const p = await collectSecurityPosture({ authStore });
  const c = p.checks.find((x) => x.id === 'identity.root_enrollment');
  assert.equal(c.status, POSTURE_STATUS.LOCKED);
  assert.ok(c.reason.includes('ROOT NOT ENROLLED'));
  assert.equal(c.evidence.status, 'not_enrolled');
});

test('DP5：注册 Root 后为 ok', async (t) => {
  const dir = tmpDir(t, 'committee-dp5-');
  const authStore = openAuthStore({ file: path.join(dir, 'auth.db') });
  t.after(() => { try { authStore.close(); } catch { /* 已关 */ } });
  authStore.addCredential({ credentialId: 'c1', principalId: 'user-root', publicKey: Buffer.from('pk') });
  authStore.markRootEnrolled({ principalId: 'user-root' });

  const p = await collectSecurityPosture({ authStore });
  const c = p.checks.find((x) => x.id === 'identity.root_enrollment');
  assert.equal(c.status, POSTURE_STATUS.OK);
  assert.ok(c.evidence.enrolledAt);
});

test('DP6：会话存储完整性来自真实检查', async (t) => {
  const dir = tmpDir(t, 'committee-dp6-');
  const authStore = openAuthStore({ file: path.join(dir, 'auth.db') });
  t.after(() => { try { authStore.close(); } catch { /* 已关 */ } });
  authStore.addCredential({ credentialId: 'c1', principalId: 'user-root', publicKey: Buffer.from('pk') });
  authStore.createSession({ sessionId: 's1', principalId: 'user-root', credentialId: 'c1' });

  const p = await collectSecurityPosture({ authStore });
  const c = p.checks.find((x) => x.id === 'identity.session_store');
  assert.equal(c.status, POSTURE_STATUS.OK);
  assert.equal(c.evidence.activeSessions, 1);
});

// ---- Key Provider ----

test('DP7：测试 Key Provider 标记为 warn', async () => {
  const kp = createInMemoryKeyProvider();
  await kp.createKey();
  const p = await collectSecurityPosture({ keyProvider: kp });
  const c = p.checks.find((x) => x.id === 'data.key_provider');
  assert.equal(c.status, POSTURE_STATUS.WARN);
  assert.ok(c.reason.includes('测试'));
});

test('DP8：Locked Key Provider 标记为 locked', async () => {
  const locked = {
    describeCapabilities: () => ({ providerId: 'locked', locked: true, reason: '无密钥提供方' }),
    listKeys: async () => [],
  };
  const p = await collectSecurityPosture({ keyProvider: locked });
  const c = p.checks.find((x) => x.id === 'data.key_provider');
  assert.equal(c.status, POSTURE_STATUS.LOCKED);
});

test('DP9：KEK 未持久化时明确警告', async () => {
  const kp = createInMemoryKeyProvider();
  await kp.createKey();
  const p = await collectSecurityPosture({ keyProvider: kp });
  const c = p.checks.find((x) => x.id === 'data.kek_persistence');
  assert.equal(c.status, POSTURE_STATUS.WARN);
  assert.ok(c.reason.includes('未持久化'));
  assert.equal(c.blocking, true);
});

// ---- Blob 加密 ----

test('DP10：明文 Blob 被标记警告', async () => {
  const p = await collectSecurityPosture({
    contentStats: { contentCount: 5, encryptedCount: 3, plaintextCount: 2 },
  });
  const c = p.checks.find((x) => x.id === 'data.blob_encryption');
  assert.equal(c.status, POSTURE_STATUS.WARN);
  assert.ok(c.reason.includes('2'));
});

test('DP11：全部加密时 blob 为 ok', async () => {
  const p = await collectSecurityPosture({
    contentStats: { contentCount: 5, encryptedCount: 5, plaintextCount: 0 },
  });
  const c = p.checks.find((x) => x.id === 'data.blob_encryption');
  assert.equal(c.status, POSTURE_STATUS.OK);
});

test('DP12：SQLite 未加密必须明确记录', async () => {
  const p = await collectSecurityPosture({});
  const c = p.checks.find((x) => x.id === 'data.sqlite_encryption');
  assert.equal(c.status, POSTURE_STATUS.WARN);
  assert.ok(c.reason.includes('未加密'));
  assert.equal(c.evidence.implemented, false);
});

// ---- 治理 / 迁移 ----

test('DP13：正式规则未激活为 locked', async () => {
  const p = await collectSecurityPosture({
    governanceInfo: { activeRuleCount: 0, candidateRuleCount: 1 },
  });
  const c = p.checks.find((x) => x.id === 'governance.active_rules');
  assert.equal(c.status, POSTURE_STATUS.LOCKED);
  assert.ok(c.reason.includes('NO FORMAL GOVERNANCE RULE ACTIVATED'));
});

test('DP14：Production Import 锁定为 locked', async () => {
  const p = await collectSecurityPosture({
    migrationInfo: { productionLocked: true, pendingManifests: 0 },
  });
  const c = p.checks.find((x) => x.id === 'migration.executor');
  assert.equal(c.status, POSTURE_STATUS.LOCKED);
  assert.ok(c.reason.includes('PRODUCTION IMPORT LOCKED'));
});

// ---- Server ----

test('DP15：非 loopback 绑定为 fail', async () => {
  const p = await collectSecurityPosture({
    serverInfo: { host: '0.0.0.0', port: 7801, tlsEnabled: false },
  });
  const c = p.checks.find((x) => x.id === 'server.binding');
  assert.equal(c.status, POSTURE_STATUS.FAIL);
});

test('DP16：无 TLS 为 warn', async () => {
  const p = await collectSecurityPosture({
    serverInfo: { host: '127.0.0.1', port: 7801, tlsEnabled: false },
  });
  const c = p.checks.find((x) => x.id === 'server.tls');
  assert.equal(c.status, POSTURE_STATUS.WARN);
});

// ---- API Boundary 真实扫描 ----

test('DP17：API 边界扫描真实读源码', (t) => {
  const dir = tmpDir(t, 'committee-dp17-');
  const apiDir = path.join(dir, 'src', 'server', 'api');
  fs.mkdirSync(apiDir, { recursive: true });
  fs.writeFileSync(path.join(apiDir, 'clean.mjs'),
    '// comment mentioning __internal\nexport const x = 1;\n');
  const r = scanApiBoundary({ srcDir: path.join(dir, 'src') });
  assert.equal(r.clean, true, '注释里的 __internal 不算违规');
  assert.deepEqual(r.violations, []);
});

test('DP18：API 边界扫描能发现真实违规', (t) => {
  const dir = tmpDir(t, 'committee-dp18-');
  const apiDir = path.join(dir, 'src', 'server', 'api');
  fs.mkdirSync(apiDir, { recursive: true });
  fs.writeFileSync(path.join(apiDir, 'dirty.mjs'),
    'const s = committee.__internal.store;\n');
  const r = scanApiBoundary({ srcDir: path.join(dir, 'src') });
  assert.equal(r.clean, false);
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].line, 1);
});

test('DP19：本项目真实 API 目录无 __internal 访问', () => {
  const r = scanApiBoundary({ srcDir: path.join(process.cwd(), 'src') });
  assert.equal(r.clean, true, `发现违规：${JSON.stringify(r.violations)}`);
  assert.ok(r.scannedFiles.length >= 1);
});

// ---- Readiness 计算 ----

test('DP20：not_verified 阻止 production_ready', () => {
  const r = computeReadinessFromChecks([
    { id: 'a', status: POSTURE_STATUS.NOT_VERIFIED, blocking: true },
    { id: 'b', status: POSTURE_STATUS.OK, blocking: true },
  ]);
  assert.notEqual(r.level, POSTURE_READINESS.PRODUCTION_READY);
  assert.equal(r.level, POSTURE_READINESS.SECURITY_READY_FOR_REVIEW);
  assert.deepEqual(r.blockingIds, ['a']);
});

test('DP21：locked 阻止 production_ready', () => {
  const r = computeReadinessFromChecks([
    { id: 'a', status: POSTURE_STATUS.LOCKED, blocking: true },
  ]);
  assert.equal(r.level, POSTURE_READINESS.SECURITY_READY_FOR_REVIEW);
});

test('DP22：fail 降为 partially_hardened', () => {
  const r = computeReadinessFromChecks([
    { id: 'a', status: POSTURE_STATUS.FAIL, blocking: true },
  ]);
  assert.equal(r.level, POSTURE_READINESS.PARTIALLY_HARDENED);
});

test('DP23：warn 降为 partially_hardened', () => {
  const r = computeReadinessFromChecks([
    { id: 'a', status: POSTURE_STATUS.WARN, blocking: true },
  ]);
  assert.equal(r.level, POSTURE_READINESS.PARTIALLY_HARDENED);
});

test('DP24：全部 ok 才 production_ready', () => {
  const r = computeReadinessFromChecks([
    { id: 'a', status: POSTURE_STATUS.OK, blocking: true },
    { id: 'b', status: POSTURE_STATUS.NOT_APPLICABLE, blocking: false },
  ]);
  assert.equal(r.level, POSTURE_READINESS.PRODUCTION_READY);
});

test('DP25：任何 not_verified 都阻止 production_ready', () => {
  // 即使标记为非 blocking，「没验证过」也不能算通过。
  // 这是防止「把未验证项标成非阻塞来骗绿」的关键约束。
  const r = computeReadinessFromChecks([
    { id: 'a', status: POSTURE_STATUS.OK, blocking: true },
    { id: 'b', status: POSTURE_STATUS.NOT_VERIFIED, blocking: false },
  ]);
  assert.notEqual(r.level, POSTURE_READINESS.PRODUCTION_READY);
});

// ---- SQLite 加密评估 ----

test('DP26：真实 SQLite 文件被判定为明文', async (t) => {
  const dir = tmpDir(t, 'committee-dp26-');
  const file = path.join(dir, 'auth.db');
  const s = openAuthStore({ file });
  s.addCredential({
    credentialId: 'marker-cred-12345', principalId: 'user-root', publicKey: Buffer.from('pk'),
  });
  s.close();

  const probe = probeSqliteEncryption({ dbFile: file, markers: ['marker-cred-12345'] });
  assert.equal(probe.exists, true);
  assert.equal(probe.plaintext, true, '必须识别为明文');
  assert.equal(probe.hasSqliteMagic, true);
  assert.deepEqual(probe.markerHits, ['marker-cred-12345'], '明文内容必须可读');
  assert.equal(probe.verdict, 'sqlite_plaintext_confirmed');
});

test('DP27：加密后的文件不被判为明文 SQLite', async (t) => {
  const dir = tmpDir(t, 'committee-dp27-');
  const file = path.join(dir, 'fake-enc.db');
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from('CMTE'), Buffer.alloc(100, 0xab),
  ]));
  const probe = probeSqliteEncryption({ dbFile: file });
  assert.equal(probe.plaintext, false);
  assert.equal(probe.hasSqliteMagic, false);
});

test('DP28：评估报告不声称 SQLite 已加密', async (t) => {
  const dir = tmpDir(t, 'committee-dp28-');
  const file = path.join(dir, 'auth.db');
  const s = openAuthStore({ file });
  s.close();
  const report = buildSqliteEncryptionReport({ dbFiles: [file] });
  assert.equal(report.sqliteEncrypted, false, '不得声称已加密');
  assert.equal(report.overallStatus, 'sqlite_encryption_unavailable');
});

test('DP29：SQLCipher 评估结论明确为未采用', () => {
  assert.equal(SQLCIPHER_ASSESSMENT.considered, true);
  assert.equal(SQLCIPHER_ASSESSMENT.decision, 'not_adopted');
  assert.equal(SQLCIPHER_ASSESSMENT.status, 'sqlite_encryption_unavailable');
  assert.ok(SQLCIPHER_ASSESSMENT.reasons.length >= 3);
  assert.ok(SQLCIPHER_ASSESSMENT.mitigations.length >= 3);
  assert.ok(SQLCIPHER_ASSESSMENT.notClaimed.some((s) => s.includes('不声称')));
});

// ---- 汇总 ----

test('DP30：summarize 按分类计数', async () => {
  const p = await collectSecurityPosture({});
  const s = summarize(p.checks);
  assert.ok(Object.keys(s).length >= 5);
  for (const [, v] of Object.entries(s)) {
    assert.equal(typeof v.total, 'number');
    assert.ok(v.total > 0);
  }
});

test('DP31：完整 posture 结构完整', async () => {
  const p = await collectSecurityPosture({});
  assert.ok(p.generatedAt);
  assert.ok(Array.isArray(p.checks));
  assert.ok(p.readiness);
  assert.ok(Array.isArray(p.blockingIssues));
  assert.ok(p.summary);
  // 所有 blockingIssues 都不是 ok
  for (const b of p.blockingIssues) {
    assert.notEqual(b.status, POSTURE_STATUS.OK);
  }
});

test('DP32：真实本机 posture 不会声称 production_ready', async () => {
  const p = await collectSecurityPosture({
    apiBoundary: scanApiBoundary({ srcDir: path.join(process.cwd(), 'src') }),
  });
  assert.notEqual(p.readiness.level, POSTURE_READINESS.PRODUCTION_READY,
    '本机环境不可能达到 production_ready');
});

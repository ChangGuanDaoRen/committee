// Security Posture 测试（POC-07）。
//
// 核心要求：不伪造生产就绪。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSecurityPosture } from '../../src/security/posture/security-posture.mjs';
import { computeReadiness, READINESS_LEVELS, isProductionReady } from '../../src/security/posture/security-readiness.mjs';
import { CHECK_STATUS } from '../../src/security/posture/security-checks.mjs';

function baseline(over = {}) {
  return {
    mode: 'production_locked',
    authenticator: { providerId: 'unavailable', testOnly: false },
    rootEnrolled: false,
    sandboxEnv: {
      osIsolationAvailable: false,
      dockerAvailable: false,
      note: '本机无可用 OS 级隔离：生产 Runtime 必须 fail-closed',
      verdict: 'os-isolation-unavailable',
    },
    adapterList: [],
    contentStats: null,
    keyProviderInfo: { providerId: 'locked', locked: true, reason: '无密钥提供方' },
    backupEncrypted: false,
    ruleSets: [],
    importExecutorLocked: true,
    pendingManifests: 0,
    bindHost: '127.0.0.1',
    tlsEnabled: false,
    apiBoundaryClean: true,
    unifiedBackupAvailable: false,
    ...over,
  };
}

test('SP1：默认基线不声称生产就绪', () => {
  const p = buildSecurityPosture(baseline());
  assert.notEqual(p.readiness, 'production_ready');
  assert.ok(['partially_hardened', 'security_ready_for_review', 'development_only'].includes(p.readiness));
});

test('SP2：Root 未初始化必须显示 ROOT NOT ENROLLED', () => {
  const p = buildSecurityPosture(baseline());
  const rootCheck = p.checks.find((c) => c.id === 'auth.root');
  assert.equal(rootCheck.status, CHECK_STATUS.LOCKED);
  assert.ok(rootCheck.detail.includes('ROOT NOT ENROLLED'));
  assert.equal(rootCheck.blocking, true);
});

test('SP3：无 OS 隔离时 runtime 检查为 fail', () => {
  const p = buildSecurityPosture(baseline());
  const rt = p.checks.find((c) => c.id === 'runtime.sandbox');
  assert.equal(rt.status, CHECK_STATUS.FAIL);
  assert.equal(rt.blocking, true);
});

test('SP4：正式治理规则未激活必须显示', () => {
  const p = buildSecurityPosture(baseline());
  const gov = p.checks.find((c) => c.id === 'governance.active');
  assert.equal(gov.status, CHECK_STATUS.LOCKED);
  assert.ok(gov.detail.includes('NO FORMAL GOVERNANCE RULE ACTIVATED'));
});

test('SP5：Import Executor 锁定必须显示', () => {
  const p = buildSecurityPosture(baseline());
  const mig = p.checks.find((c) => c.id === 'migration.executor');
  assert.equal(mig.status, CHECK_STATUS.LOCKED);
  assert.ok(mig.detail.includes('已锁定'));
});

test('SP6：SQLite 未加密必须明确记录', () => {
  const p = buildSecurityPosture(baseline());
  const sq = p.checks.find((c) => c.id === 'knowledge.sqlite');
  assert.equal(sq.status, CHECK_STATUS.WARN);
  assert.ok(sq.detail.includes('未加密'));
});

test('SP7：明文 Blob 被标记为警告', () => {
  const p = buildSecurityPosture(baseline({
    contentStats: { contentCount: 5, encryptedCount: 2, plaintextCount: 3 },
  }));
  const blob = p.checks.find((c) => c.id === 'knowledge.blob');
  assert.equal(blob.status, CHECK_STATUS.WARN);
  assert.ok(blob.detail.includes('3/5'));
});

test('SP8：全部加密时 blob 检查为 ok', () => {
  const p = buildSecurityPosture(baseline({
    contentStats: { contentCount: 5, encryptedCount: 5, plaintextCount: 0 },
  }));
  const blob = p.checks.find((c) => c.id === 'knowledge.blob');
  assert.equal(blob.status, CHECK_STATUS.OK);
});

test('SP9：testOnly Adapter 被标记', () => {
  const p = buildSecurityPosture(baseline({
    adapterList: [{ adapterId: 'fake', testOnly: true }],
  }));
  const ad = p.checks.find((c) => c.id === 'runtime.adapters');
  assert.equal(ad.status, CHECK_STATUS.WARN);
});

test('SP10：非 loopback 绑定为 fail', () => {
  const p = buildSecurityPosture(baseline({ bindHost: '0.0.0.0' }));
  const lb = p.checks.find((c) => c.id === 'server.loopback');
  assert.equal(lb.status, CHECK_STATUS.FAIL);
});

test('SP11：Server 访问 __internal 为 fail', () => {
  const p = buildSecurityPosture(baseline({ apiBoundaryClean: false }));
  const ab = p.checks.find((c) => c.id === 'server.api-boundary');
  assert.equal(ab.status, CHECK_STATUS.FAIL);
});

test('SP12：readiness 有 blocking fail 时最多 partially_hardened', () => {
  const r = computeReadiness([
    { id: 'a', status: 'fail', blocking: true },
    { id: 'b', status: 'ok', blocking: false },
  ]);
  assert.equal(r.level, 'partially_hardened');
});

test('SP13：readiness 有 blocking locked 时最多 security_ready_for_review', () => {
  const r = computeReadiness([
    { id: 'a', status: 'locked', blocking: true },
    { id: 'b', status: 'ok', blocking: false },
  ]);
  assert.equal(r.level, 'security_ready_for_review');
});

test('SP14：全部 ok 才可能 production_ready', () => {
  const r = computeReadiness([
    { id: 'a', status: 'ok', blocking: true },
    { id: 'b', status: 'not_applicable', blocking: false },
  ]);
  assert.equal(r.level, 'production_ready');
  assert.equal(isProductionReady(r), true);
});

test('SP15：readiness 等级有序', () => {
  assert.deepEqual([...READINESS_LEVELS], [
    'locked', 'development_only', 'partially_hardened',
    'security_ready_for_review', 'production_ready',
  ]);
});

test('SP16：posture 不含密钥或完整绝对路径', () => {
  const p = buildSecurityPosture(baseline());
  const text = JSON.stringify(p);
  // 不含 64 位十六进制（可能是密钥）
  assert.equal(/[0-9a-f]{64}/.test(text), false, '不得含 64 位十六进制串');
  // 不含 Windows 绝对路径
  assert.equal(/[A-Z]:\\\\Users/i.test(text), false, '不得含用户绝对路径');
});

test('SP17：posture 带 disclaimer', () => {
  const p = buildSecurityPosture(baseline());
  assert.ok(p.disclaimer.includes('production_ready'));
  assert.ok(p.disclaimer.includes('Root 初始化'));
});

test('SP18：test_only 模式被标记为警告', () => {
  const p = buildSecurityPosture(baseline({ mode: 'test_only' }));
  const m = p.checks.find((c) => c.id === 'server.mode');
  assert.equal(m.status, CHECK_STATUS.WARN);
  assert.ok(m.detail.includes('test_only'));
});

test('SP19：blockingReasons 只含阻塞项', () => {
  const p = buildSecurityPosture(baseline());
  assert.ok(p.blockingReasons.length > 0);
  for (const b of p.blockingReasons) {
    assert.notEqual(b.status, 'ok');
  }
});

test('SP20：TLS 未启用被标记', () => {
  const p = buildSecurityPosture(baseline());
  const tls = p.checks.find((c) => c.id === 'server.tls');
  assert.equal(tls.status, CHECK_STATUS.WARN);
  assert.ok(tls.detail.includes('无 TLS'));
});

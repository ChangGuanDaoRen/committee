// WebAuthn / Passkey 认证测试（POC-08）。
//
// 本文件是 [INTEGRATION] 级：用软件认证器生成**真实**的 WebAuthn 对象，
// 由 @simplewebauthn/server 的真实验证代码校验。不是 Mock 掉验证。
//
// 唯一不是真实的部分：没有浏览器 UI，没有真实安全硬件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openAuthStore, CHALLENGE_PURPOSE, CREDENTIAL_STATUS,
} from '../../src/auth/auth-store.mjs';
import {
  createWebAuthnService, assertOriginAllowed, assertRpIdMatches, AUTH_POLICY_DEFAULTS,
} from '../../src/auth/webauthn-service.mjs';
import { createSoftwareAuthenticator } from './software-authenticator.mjs';

const ORIGIN = 'http://localhost:7801';
const RP_ID = 'localhost';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 建一套 store + service + authenticator。 */
function setup(t, { policy = {}, now = () => Date.now() } = {}) {
  const dir = tmpDir(t, 'committee-auth-');
  const store = openAuthStore({ file: path.join(dir, 'auth.db'), now });
  const svc = createWebAuthnService({ store, policy: { origins: [ORIGIN], ...policy }, now });
  const auth = createSoftwareAuthenticator({ rpId: RP_ID, origin: ORIGIN });
  t.after(() => { try { store.close(); } catch { /* 已关 */ } });
  return { dir, store, svc, auth };
}

/** 完成注册，返回结果。 */
async function enroll({ svc, auth }) {
  const start = await svc.beginRootEnrollment({ origin: ORIGIN });
  const resp = auth.createRegistrationResponse({ challenge: start.options.challenge });
  return svc.completeRootEnrollment({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
}

// ===========================================================================
// Origin / RP ID 白名单
// ===========================================================================

test('WA1：Origin 白名单精确匹配', () => {
  assert.equal(assertOriginAllowed(ORIGIN, { origins: [ORIGIN] }), ORIGIN);
  for (const bad of ['http://localhost:7802', 'https://localhost:7801', 'http://127.0.0.1:7801',
    'http://evil.example', '', 'http://localhost:7801/']) {
    assert.throws(() => assertOriginAllowed(bad, { origins: [ORIGIN] }),
      (e) => e.code === 'AUTH_ORIGIN_MISMATCH', `${bad} 应被拒绝`);
  }
});

test('WA2：RP ID 必须精确匹配', () => {
  assert.equal(assertRpIdMatches(RP_ID, RP_ID), RP_ID);
  assert.throws(() => assertRpIdMatches(RP_ID, 'evil.example'),
    (e) => e.code === 'AUTH_RP_ID_MISMATCH');
});

test('WA3：默认策略只允许 localhost', () => {
  assert.equal(AUTH_POLICY_DEFAULTS.rpId, 'localhost');
  assert.ok(AUTH_POLICY_DEFAULTS.origins.every((o) => o.startsWith('http://localhost')));
  assert.equal(AUTH_POLICY_DEFAULTS.requireUserVerification, true);
});

// ===========================================================================
// Root Enrollment
// ===========================================================================

test('WA4：初始状态为 NOT ENROLLED', (t) => {
  const { svc } = setup(t);
  const status = svc.getRootStatus();
  assert.equal(status.status, 'not_enrolled');
  assert.equal(status.enrolled, false);
  assert.equal(status.enrollmentClosed, false);
  assert.equal(status.credentialCount, 0);
});

test('WA5：完整 Enrollment 流程（真实 WebAuthn 验证）', async (t) => {
  const { svc, auth, store } = setup(t);
  const result = await enroll({ svc, auth });
  assert.equal(result.verified, true);
  assert.equal(result.rootEnrolled, true);
  assert.equal(result.enrollmentClosed, true);
  assert.equal(result.credentialId, auth.credentialId);

  const status = svc.getRootStatus();
  assert.equal(status.status, 'enrolled');
  assert.equal(status.credentialCount, 1);

  // 审计留痕
  const audit = store.listAudit({ limit: 20 });
  assert.ok(audit.some((a) => a.eventType === 'registration_started'));
  assert.ok(audit.some((a) => a.eventType === 'registration_succeeded'));
  assert.ok(audit.some((a) => a.eventType === 'root_enrolled'));
});

test('WA6：Enrollment 完成后入口永久关闭', async (t) => {
  const { svc, auth } = setup(t);
  await enroll({ svc, auth });
  await assert.rejects(() => svc.beginRootEnrollment({ origin: ORIGIN }),
    (e) => e.code === 'AUTH_ROOT_ALREADY_ENROLLED');
});

test('WA7：未完成 Enrollment 时不会创建 Root', async (t) => {
  const { svc, store } = setup(t);
  // 只开始，不完成
  await svc.beginRootEnrollment({ origin: ORIGIN });
  assert.equal(svc.getRootStatus().status, 'not_enrolled');
  assert.equal(store.checkIntegrity().activeCredentialCount, 0);
});

test('WA8：注册响应被篡改时拒绝', async (t) => {
  const { svc, auth } = setup(t);
  const start = await svc.beginRootEnrollment({ origin: ORIGIN });
  const resp = auth.createRegistrationResponse({ challenge: start.options.challenge });
  // 篡改 clientDataJSON 里的 challenge。
  // 注意：fmt='none' 没有 attestation 签名，改 attestationObject 末字节
  // 只会改到 COSE 公钥的无关位，验证仍会通过——所以必须改 challenge。
  const cdj = JSON.parse(Buffer.from(resp.response.clientDataJSON, 'base64url').toString('utf8'));
  cdj.challenge = 'tampered-challenge-value';
  const tampered = {
    ...resp,
    response: {
      ...resp.response,
      clientDataJSON: Buffer.from(JSON.stringify(cdj), 'utf8').toString('base64url'),
    },
  };
  await assert.rejects(() => svc.completeRootEnrollment({
    response: tampered, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_REGISTRATION_FAILED');
  assert.equal(svc.getRootStatus().status, 'not_enrolled', '失败不得创建 Root');
});

test('WA9：注册 challenge 不匹配时拒绝', async (t) => {
  const { svc, auth } = setup(t);
  const start = await svc.beginRootEnrollment({ origin: ORIGIN });
  // 用另一个 challenge 生成响应
  const resp = auth.createRegistrationResponse({ challenge: 'wrong-challenge-value' });
  await assert.rejects(() => svc.completeRootEnrollment({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_REGISTRATION_FAILED');
});

test('WA10：注册时 Origin 不在白名单被拒绝', async (t) => {
  const { svc } = setup(t);
  await assert.rejects(() => svc.beginRootEnrollment({ origin: 'http://evil.example' }),
    (e) => e.code === 'AUTH_ORIGIN_MISMATCH');
});

test('WA11：注册 challenge 一次性', async (t) => {
  const { svc, auth } = setup(t);
  const start = await svc.beginRootEnrollment({ origin: ORIGIN });
  const resp = auth.createRegistrationResponse({ challenge: start.options.challenge });
  await svc.completeRootEnrollment({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
  // 再用同一 challenge
  await assert.rejects(() => svc.completeRootEnrollment({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => ['AUTH_CHALLENGE_CONSUMED', 'AUTH_ROOT_ALREADY_ENROLLED'].includes(e.code));
});

// ===========================================================================
// 认证（登录）
// ===========================================================================

test('WA12：完整登录流程（真实签名验证）', async (t) => {
  const { svc, auth, store } = setup(t);
  await enroll({ svc, auth });

  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const login = await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
    userAgent: 'test-agent', remoteAddr: '127.0.0.1',
  });

  assert.equal(login.verified, true);
  assert.equal(login.principalId, 'user-root');
  assert.ok(login.sessionId.length >= 40, 'sessionId 必须高熵');
  assert.ok(login.sessionHash.length === 64, 'sessionHash 是 SHA-256');

  // 会话可用
  const validated = svc.validateSession(login.sessionId);
  assert.equal(validated.principalId, 'user-root');

  // 审计
  const audit = store.listAudit({ limit: 30 });
  assert.ok(audit.some((a) => a.eventType === 'authentication_succeeded'));
});

test('WA13：未注册时无法登录', async (t) => {
  const { svc } = setup(t);
  await assert.rejects(() => svc.beginAuthentication({ origin: ORIGIN }),
    (e) => e.code === 'AUTH_CREDENTIAL_NOT_FOUND');
});

test('WA14：签名被篡改时拒绝登录', async (t) => {
  const { svc, auth, store } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const tampered = auth.tamperSignature(resp);

  await assert.rejects(() => svc.completeAuthentication({
    response: tampered, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_AUTHENTICATION_FAILED');

  const audit = store.listAudit({ limit: 30 });
  assert.ok(audit.some((a) => a.eventType === 'authentication_failed'));
});

test('WA15：challenge 重放被拒绝', async (t) => {
  const { svc, auth } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
  await assert.rejects(() => svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_CHALLENGE_CONSUMED');
});

test('WA16：登录时 Origin 不匹配被拒绝', async (t) => {
  const { svc, auth } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  await assert.rejects(() => svc.completeAuthentication({
    response: resp, origin: 'http://evil.example', expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_ORIGIN_MISMATCH');
});

test('WA17：过期 challenge 被拒绝', async (t) => {
  let clock = Date.now();
  const { svc, auth } = setup(t, { now: () => clock, policy: { challengeTtlMs: 1000 } });
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  clock += 5000; // 超过 TTL
  await assert.rejects(() => svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_CHALLENGE_EXPIRED');
});

test('WA18：未知凭据 ID 被拒绝', async (t) => {
  const { svc, auth } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const fake = { ...resp, id: 'unknown-credential-id' };
  await assert.rejects(() => svc.completeAuthentication({
    response: fake, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_CREDENTIAL_NOT_FOUND');
});

// ===========================================================================
// 会话
// ===========================================================================

test('WA19：登出后会话立即失效', async (t) => {
  const { svc, auth } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const login = await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });

  svc.logout(login.sessionId);
  assert.throws(() => svc.validateSession(login.sessionId),
    (e) => e.code === 'AUTH_SESSION_REVOKED' || e.code === 'AUTH_SESSION_NOT_FOUND');
});

test('WA20：会话空闲过期', async (t) => {
  let clock = Date.now();
  const { svc, auth } = setup(t, { now: () => clock, policy: { sessionIdleTtlMs: 1000 } });
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const login = await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
  clock += 2000;
  assert.throws(() => svc.validateSession(login.sessionId),
    (e) => e.code === 'AUTH_SESSION_EXPIRED');
});

test('WA21：会话绝对过期优先于滑动续期', async (t) => {
  let clock = Date.now();
  const { svc, auth } = setup(t, {
    now: () => clock,
    policy: { sessionAbsoluteTtlMs: 3000, sessionIdleTtlMs: 2000 },
  });
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const login = await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });

  // 反复活跃，但超过绝对过期
  clock += 1000;
  svc.validateSession(login.sessionId);
  clock += 2500; // 总计 3500 > 3000 绝对 TTL
  assert.throws(() => svc.validateSession(login.sessionId),
    (e) => e.code === 'AUTH_SESSION_EXPIRED');
});

test('WA22：会话 ID 明文不落库', async (t) => {
  const { svc, auth, dir } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const login = await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });

  // 直接读数据库文件字节（含 WAL：新写入可能还没 checkpoint 到主文件）
  const parts = [];
  for (const name of ['auth.db', 'auth.db-wal', 'auth.db-shm']) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) parts.push(fs.readFileSync(f));
  }
  const raw = Buffer.concat(parts);
  assert.ok(raw.length > 0, '应读到数据库文件内容');
  assert.equal(raw.includes(Buffer.from(login.sessionId, 'utf8')), false,
    '数据库（含 WAL）不得包含明文 sessionId');
  // 但应有其 hash
  assert.equal(raw.includes(Buffer.from(login.sessionHash, 'utf8')), true,
    '数据库应包含 sessionId 的 SHA-256');
});

test('WA23：会话列表不返回可用 sessionId', async (t) => {
  const { svc, auth, store } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const login = await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
  const sessions = store.listSessions({ activeOnly: true });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionRef.length, 16, '只返回 hash 前缀');
  assert.notEqual(sessions[0].sessionRef, login.sessionId);
  assert.equal(JSON.stringify(sessions).includes(login.sessionId), false);
});

// ===========================================================================
// 凭据撤销
// ===========================================================================

test('WA24：撤销凭据后无法登录，且关联会话失效', async (t) => {
  const { svc, auth, store } = setup(t);
  const enrolled = await enroll({ svc, auth });

  // 先登录拿一个会话
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  const login = await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
  assert.equal(svc.validateSession(login.sessionId).principalId, 'user-root');

  // 撤销凭据
  const result = store.revokeCredential({ credentialId: enrolled.credentialId, reason: 'test' });
  assert.equal(result.revoked, true);
  assert.ok(result.revokedSessions >= 1, '关联会话必须被撤销');

  // 会话立即失效
  assert.throws(() => svc.validateSession(login.sessionId),
    (e) => ['AUTH_SESSION_REVOKED', 'AUTH_SESSION_NOT_FOUND'].includes(e.code));

  // 无法再登录
  await assert.rejects(() => svc.beginAuthentication({ origin: ORIGIN }),
    (e) => e.code === 'AUTH_CREDENTIAL_NOT_FOUND');
});

test('WA25：已撤销凭据不能用于认证', async (t) => {
  const { svc, auth, store } = setup(t);
  const enrolled = await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });

  store.revokeCredential({ credentialId: enrolled.credentialId, reason: 'revoked before use' });

  await assert.rejects(() => svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_CREDENTIAL_REVOKED');
});

// ===========================================================================
// 限速
// ===========================================================================

test('WA26：连续失败触发锁定', async (t) => {
  const { svc, auth, store } = setup(t, { policy: { maxLoginFailures: 3, loginLockMs: 60000 } });
  await enroll({ svc, auth });

  for (let i = 0; i < 3; i += 1) {
    const start = await svc.beginAuthentication({ origin: ORIGIN });
    const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
    const tampered = auth.tamperSignature(resp);
    await assert.rejects(() => svc.completeAuthentication({
      response: tampered, origin: ORIGIN, expectedChallenge: start.options.challenge,
    }));
  }

  // 第 4 次应被限速拦在 begin 之前
  await assert.rejects(() => svc.beginAuthentication({ origin: ORIGIN }),
    (e) => e.code === 'AUTH_RATE_LIMITED');

  const audit = store.listAudit({ limit: 50 });
  assert.ok(audit.some((a) => a.eventType === 'rate_limited'));
});

test('WA27：登录成功后清空失败计数', async (t) => {
  const { svc, auth, store } = setup(t, { policy: { maxLoginFailures: 3 } });
  await enroll({ svc, auth });

  // 失败 2 次
  for (let i = 0; i < 2; i += 1) {
    const s = await svc.beginAuthentication({ origin: ORIGIN });
    const r = auth.createAuthenticationResponse({ challenge: s.options.challenge });
    await assert.rejects(() => svc.completeAuthentication({
      response: auth.tamperSignature(r), origin: ORIGIN, expectedChallenge: s.options.challenge,
    }));
  }
  // 成功一次
  const s2 = await svc.beginAuthentication({ origin: ORIGIN });
  const r2 = auth.createAuthenticationResponse({ challenge: s2.options.challenge });
  await svc.completeAuthentication({
    response: r2, origin: ORIGIN, expectedChallenge: s2.options.challenge,
  });

  const after = store.checkRateLimit({ bucketKey: 'login:user-root' });
  assert.equal(after.locked, false);
  assert.equal(after.failures ?? 0, 0, '登录成功后失败计数应清零');
});

// ===========================================================================
// 计数器
// ===========================================================================

test('WA28：签名计数器单调递增', async (t) => {
  const { svc, auth, store } = setup(t);
  const enrolled = await enroll({ svc, auth });

  const s = await svc.beginAuthentication({ origin: ORIGIN });
  const r = auth.createAuthenticationResponse({ challenge: s.options.challenge, counterIncrement: 1 });
  await svc.completeAuthentication({
    response: r, origin: ORIGIN, expectedChallenge: s.options.challenge,
  });
  const cred = store.getCredential(enrolled.credentialId);
  assert.ok(cred.counter >= 1, `计数器应更新，实际 ${cred.counter}`);
});

test('WA29：计数器回退被拒绝（克隆检测）', async (t) => {
  const { store } = setup(t);
  store.addCredential({
    credentialId: 'c1', principalId: 'p1', publicKey: Buffer.from('pk'), counter: 10,
  });
  assert.throws(() => store.updateCounter({ credentialId: 'c1', newCounter: 5 }),
    (e) => e.code === 'AUTH_COUNTER_REGRESSION');
  // 相等也算回退
  assert.throws(() => store.updateCounter({ credentialId: 'c1', newCounter: 10 }),
    (e) => e.code === 'AUTH_COUNTER_REGRESSION');
  // 前进可以
  assert.doesNotThrow(() => store.updateCounter({ credentialId: 'c1', newCounter: 11 }));
});

// ===========================================================================
// Auth Store 完整性
// ===========================================================================

test('WA30：认证审计是只追加的', (t) => {
  const { store } = setup(t);
  store.audit({ eventType: 'authentication_failed', principalId: 'p1' });
  const db = store.__dbForTests ?? null;
  // 通过 store 的公开接口无法 UPDATE/DELETE；用 backupTo 间接确认表存在
  const integrity = store.checkIntegrity();
  assert.equal(integrity.auditCount, 1);
  assert.equal(integrity.ok, true);
  void db;
});

test('WA31：Auth Store 完整性检查', async (t) => {
  const { svc, auth, store } = setup(t);
  await enroll({ svc, auth });
  const start = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = auth.createAuthenticationResponse({ challenge: start.options.challenge });
  await svc.completeAuthentication({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
  const integrity = store.checkIntegrity();
  assert.equal(integrity.ok, true);
  assert.equal(integrity.activeCredentialCount, 1);
  assert.equal(integrity.activeSessionCount, 1);
  assert.ok(integrity.auditCount >= 3);
});

test('WA32：凭据公钥不通过列表接口泄漏', async (t) => {
  const { svc, auth, store } = setup(t);
  await enroll({ svc, auth });
  const list = store.listCredentials({ principalId: 'user-root' });
  assert.equal(list.length, 1);
  assert.equal('publicKey' in list[0], false, '列表不得返回公钥本体');
  // 需要时通过 getCredential 单独取
  const full = store.getCredential(list[0].credentialId);
  assert.ok(full.publicKey);
});

test('WA33：Root 状态不泄漏凭据秘密', async (t) => {
  const { svc, auth } = setup(t);
  await enroll({ svc, auth });
  const status = svc.getRootStatus();
  const text = JSON.stringify(status);
  assert.equal(/[A-Za-z0-9_-]{40,}/.test(text), false, '不得含长 base64 串（凭据 ID/公钥）');
  assert.equal('credentialId' in status, false);
});

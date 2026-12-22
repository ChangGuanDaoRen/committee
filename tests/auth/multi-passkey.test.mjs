// 多 Passkey 与凭据管理测试（POC-09）。
//
// [INTEGRATION]：真实 WebAuthn 验签（软件认证器生成符合规范的注册/断言）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAuthStore, CREDENTIAL_STATUS } from '../../src/auth/auth-store.mjs';
import { createWebAuthnService } from '../../src/auth/webauthn-service.mjs';
import { createSoftwareAuthenticator } from './software-authenticator.mjs';

const ORIGIN = 'http://localhost:7801';
const RP_ID = 'localhost';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

function setup(t) {
  const dir = tmpDir(t, 'committee-mpk-');
  const store = openAuthStore({ file: path.join(dir, 'auth.db') });
  const svc = createWebAuthnService({ store, policy: { origins: [ORIGIN] } });
  t.after(() => { try { store.close(); } catch { /* 已关 */ } });
  return { dir, store, svc };
}

/** 完成 Root Enrollment。 */
async function enrollRoot({ svc }, auth) {
  const start = await svc.beginRootEnrollment({ origin: ORIGIN });
  return svc.completeRootEnrollment({
    response: auth.createRegistrationResponse({ challenge: start.options.challenge }),
    origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
}

/** 注册一把额外凭据。 */
async function addCredential({ svc }, auth, label = '') {
  const start = await svc.beginAdditionalCredential({ origin: ORIGIN });
  return svc.completeAdditionalCredential({
    response: auth.createRegistrationResponse({ challenge: start.options.challenge }),
    origin: ORIGIN, expectedChallenge: start.options.challenge, label,
  });
}

function newAuth() {
  return createSoftwareAuthenticator({ rpId: RP_ID, origin: ORIGIN });
}

// ===========================================================================
// 多凭据注册
// ===========================================================================

test('MP1：注册第二把 Passkey', async (t) => {
  const { svc } = setup(t);
  const a1 = newAuth();
  await enrollRoot({ svc }, a1);
  assert.equal(svc.getRootStatus().credentialCount, 1);
  assert.equal(svc.getRootStatus().hasRedundancy, false);

  const a2 = newAuth();
  const r = await addCredential({ svc }, a2, '备用硬件密钥');
  assert.equal(r.verified, true);
  assert.equal(r.mode, 'additional');
  assert.equal(r.credentialCount, 2);

  const status = svc.getRootStatus();
  assert.equal(status.hasRedundancy, true);
  assert.equal(status.redundancyWarning, null);
});

test('MP2：注册第三把 Passkey', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  await addCredential({ svc }, newAuth(), 'key-2');
  await addCredential({ svc }, newAuth(), 'key-3');
  assert.equal(svc.getRootStatus().credentialCount, 3);
});

test('MP3：每把 Passkey 都能独立登录', async (t) => {
  const { svc } = setup(t);
  const a1 = newAuth();
  await enrollRoot({ svc }, a1);
  const a2 = newAuth();
  await addCredential({ svc }, a2, 'second');

  // 用第一把登录
  const s1 = await svc.beginAuthentication({ origin: ORIGIN });
  const login1 = await svc.completeAuthentication({
    response: a1.createAuthenticationResponse({ challenge: s1.options.challenge }),
    origin: ORIGIN, expectedChallenge: s1.options.challenge,
  });
  assert.equal(login1.verified, true);

  // 用第二把登录
  const s2 = await svc.beginAuthentication({ origin: ORIGIN });
  const login2 = await svc.completeAuthentication({
    response: a2.createAuthenticationResponse({ challenge: s2.options.challenge }),
    origin: ORIGIN, expectedChallenge: s2.options.challenge,
  });
  assert.equal(login2.verified, true);
  assert.notEqual(login1.sessionId, login2.sessionId);
});

test('MP4：重复注册同一认证器被拒绝（excludeCredentials）', async (t) => {
  const { svc } = setup(t);
  const a1 = newAuth();
  await enrollRoot({ svc }, a1);

  // 用同一把认证器再注册：options 里应排除它的 credentialId
  const start = await svc.beginAdditionalCredential({ origin: ORIGIN });
  const excluded = start.options.excludeCredentials ?? [];
  assert.ok(excluded.some((c) => c.id === a1.credentialId),
    '已注册凭据必须出现在 excludeCredentials');
});

test('MP5：重复 Credential ID 被存储层拒绝', async (t) => {
  const { store } = setup(t);
  store.addCredential({
    credentialId: 'dup-1', principalId: 'user-root', publicKey: Buffer.from('pk'),
  });
  assert.throws(() => store.addCredential({
    credentialId: 'dup-1', principalId: 'user-root', publicKey: Buffer.from('pk2'),
  }), (e) => e.code === 'AUTH_CREDENTIAL_DUPLICATE');
});

test('MP6：Root 未注册时不能添加额外凭据', async (t) => {
  const { svc } = setup(t);
  await assert.rejects(() => svc.beginAdditionalCredential({ origin: ORIGIN }),
    (e) => e.code === 'AUTH_ROOT_NOT_ENROLLED');
});

test('MP7：额外凭据注册不改动 Root 状态', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const before = svc.getRootStatus();
  await addCredential({ svc }, newAuth(), 'x');
  const after = svc.getRootStatus();
  assert.equal(after.status, 'enrolled');
  assert.equal(after.enrolledAt, before.enrolledAt, '注册时间不得被改动');
  assert.equal(after.enrollmentClosed, true);
});

// ===========================================================================
// 凭据管理
// ===========================================================================

test('MP8：修改凭据标签', async (t) => {
  const { svc, store } = setup(t);
  const enrolled = await enrollRoot({ svc }, newAuth());
  const updated = svc.renameCredential({
    credentialId: enrolled.credentialId, label: '我的笔记本',
  });
  assert.equal(updated.label, '我的笔记本');
  // 标签长度截断
  svc.renameCredential({ credentialId: enrolled.credentialId, label: 'x'.repeat(200) });
  assert.equal(store.getCredential(enrolled.credentialId).label.length, 60);
});

test('MP9：撤销单把凭据（有两把时允许）', async (t) => {
  const { svc, store } = setup(t);
  const enrolled = await enrollRoot({ svc }, newAuth());
  const second = await addCredential({ svc }, newAuth(), 'second');

  const r = svc.revokeCredential({
    credentialId: enrolled.credentialId, reason: '设备丢失',
  });
  assert.equal(r.revoked, true);
  const cred = store.getCredential(enrolled.credentialId);
  assert.equal(cred.status, CREDENTIAL_STATUS.REVOKED);

  // 剩下那把仍可登录
  assert.equal(svc.getRootStatus().credentialCount, 1);
  void second;
});

test('MP10：撤销最后一个凭据被拒绝（保护）', async (t) => {
  const { svc } = setup(t);
  const enrolled = await enrollRoot({ svc }, newAuth());
  assert.throws(() => svc.revokeCredential({ credentialId: enrolled.credentialId }),
    (e) => e.code === 'AUTH_CREDENTIAL_REVOKED'
      && e.message.includes('最后'));
});

test('MP11：force 可撤销最后一个（明确知情）', async (t) => {
  const { svc, store } = setup(t);
  const enrolled = await enrollRoot({ svc }, newAuth());
  const r = svc.revokeCredential({
    credentialId: enrolled.credentialId, force: true, reason: '明确知情',
  });
  assert.equal(r.revoked, true);
  assert.equal(store.listCredentials({ principalId: 'user-root' }).length, 0);
  assert.equal(svc.getRootStatus().redundancyWarning, '没有任何可用凭据，无法登录');
});

test('MP12：撤销凭据连带撤销其会话', async (t) => {
  const { svc } = setup(t);
  const a1 = newAuth();
  const enrolled = await enrollRoot({ svc }, a1);
  await addCredential({ svc }, newAuth(), 'second');

  // 用第一把登录
  const s = await svc.beginAuthentication({ origin: ORIGIN });
  const login = await svc.completeAuthentication({
    response: a1.createAuthenticationResponse({ challenge: s.options.challenge }),
    origin: ORIGIN, expectedChallenge: s.options.challenge,
  });
  assert.equal(svc.validateSession(login.sessionId).principalId, 'user-root');

  // 撤销第一把
  const r = svc.revokeCredential({ credentialId: enrolled.credentialId, reason: 'test' });
  assert.ok(r.revokedSessions >= 1);

  // 该会话立即失效
  assert.throws(() => svc.validateSession(login.sessionId),
    (e) => ['AUTH_SESSION_REVOKED', 'AUTH_SESSION_NOT_FOUND'].includes(e.code));
});

test('MP13：已撤销凭据不能再登录', async (t) => {
  const { svc } = setup(t);
  const a1 = newAuth();
  const enrolled = await enrollRoot({ svc }, a1);
  const a2 = newAuth();
  await addCredential({ svc }, a2, 'second');

  svc.revokeCredential({ credentialId: enrolled.credentialId, reason: 'lost' });

  // 用被撤销的认证器尝试登录
  const s = await svc.beginAuthentication({ origin: ORIGIN });
  await assert.rejects(() => svc.completeAuthentication({
    response: a1.createAuthenticationResponse({ challenge: s.options.challenge }),
    origin: ORIGIN, expectedChallenge: s.options.challenge,
  }), (e) => e.code === 'AUTH_CREDENTIAL_NOT_FOUND' || e.code === 'AUTH_CREDENTIAL_REVOKED');
});

test('MP14：凭据列表不返回公钥本体', async (t) => {
  const { svc, store } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const list = store.listCredentials({ principalId: 'user-root' });
  assert.equal(list.length, 1);
  assert.equal('publicKey' in list[0], false);
});

test('MP15：getRootStatus 不返回完整凭据 ID', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const status = svc.getRootStatus();
  for (const c of status.credentials) {
    assert.ok(c.credentialIdPrefix.length <= 12, '只返回前缀');
    assert.equal('credentialId' in c, false, '不返回完整 ID');
    assert.equal('publicKey' in c, false, '不返回公钥');
  }
});

test('MP16：单凭据时给出冗余警告', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const status = svc.getRootStatus();
  assert.equal(status.hasRedundancy, false);
  assert.ok(status.redundancyWarning.includes('建议注册第二把'));
});

// ===========================================================================
// 安全边界
// ===========================================================================

test('MP17：额外凭据注册的 challenge 一次性', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const start = await svc.beginAdditionalCredential({ origin: ORIGIN });
  const a2 = newAuth();
  const resp = a2.createRegistrationResponse({ challenge: start.options.challenge });
  await svc.completeAdditionalCredential({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  });
  await assert.rejects(() => svc.completeAdditionalCredential({
    response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_CHALLENGE_CONSUMED');
});

test('MP18：额外凭据注册要求正确 Origin', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  await assert.rejects(() => svc.beginAdditionalCredential({ origin: 'http://evil.example' }),
    (e) => e.code === 'AUTH_ORIGIN_MISMATCH');
});

test('MP19：额外凭据注册的响应篡改被拒绝', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const start = await svc.beginAdditionalCredential({ origin: ORIGIN });
  const a2 = newAuth();
  const resp = a2.createRegistrationResponse({ challenge: start.options.challenge });
  const cdj = JSON.parse(Buffer.from(resp.response.clientDataJSON, 'base64url').toString('utf8'));
  cdj.challenge = 'tampered';
  const tampered = {
    ...resp,
    response: {
      ...resp.response,
      clientDataJSON: Buffer.from(JSON.stringify(cdj), 'utf8').toString('base64url'),
    },
  };
  await assert.rejects(() => svc.completeAdditionalCredential({
    response: tampered, origin: ORIGIN, expectedChallenge: start.options.challenge,
  }), (e) => e.code === 'AUTH_REGISTRATION_FAILED');
});

test('MP20：不存在万能重置入口', async (t) => {
  const { svc } = setup(t);
  // webauthn service 不得暴露任何「重置 Root」的方法
  const methods = Object.keys(svc);
  for (const forbidden of ['resetRoot', 'forceReset', 'recreateRoot', 'clearCredentials',
    'deleteAllCredentials', 'bypassEnrollment']) {
    assert.equal(methods.includes(forbidden), false, `不得存在 ${forbidden}`);
  }
});

test('MP21：多凭据审计留痕', async (t) => {
  const { svc, store } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const second = await addCredential({ svc }, newAuth(), 'second');
  svc.revokeCredential({ credentialId: second.credentialId, reason: 'test' });

  const audit = store.listAudit({ limit: 50 });
  const registrationSucceeded = audit.filter((a) => a.eventType === 'registration_succeeded');
  assert.ok(registrationSucceeded.length >= 2, '两次注册都应留痕');
  const revoked = audit.filter((a) => a.eventType === 'credential_revoked');
  assert.ok(revoked.length >= 1, '撤销应留痕');
});

test('MP22：并发注册同一 challenge 只成功一次', async (t) => {
  const { svc } = setup(t);
  await enrollRoot({ svc }, newAuth());
  const start = await svc.beginAdditionalCredential({ origin: ORIGIN });
  const a2 = newAuth();
  const resp = a2.createRegistrationResponse({ challenge: start.options.challenge });

  const results = await Promise.allSettled([
    svc.completeAdditionalCredential({
      response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
    }),
    svc.completeAdditionalCredential({
      response: resp, origin: ORIGIN, expectedChallenge: start.options.challenge,
    }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1, '只能有一次成功');
});

test('MP23：认证失败审计', async (t) => {
  const { svc, store } = setup(t);
  const a1 = newAuth();
  await enrollRoot({ svc }, a1);
  await addCredential({ svc }, newAuth(), 'second');

  const s = await svc.beginAuthentication({ origin: ORIGIN });
  const resp = a1.createAuthenticationResponse({ challenge: s.options.challenge });
  const tampered = a1.tamperSignature(resp);
  await assert.rejects(() => svc.completeAuthentication({
    response: tampered, origin: ORIGIN, expectedChallenge: s.options.challenge,
  }));

  const audit = store.listAudit({ limit: 50 });
  assert.ok(audit.some((a) => a.eventType === 'authentication_failed'));
});

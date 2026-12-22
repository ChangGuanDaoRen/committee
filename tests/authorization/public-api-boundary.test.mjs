// POC-04 前置安全回归：公开 API 边界与 Authenticator 实例绑定。
//
// 这组测试守的是两条真实边界：
//   1. 公开包 API 不能直接暴露「能自签身份 / 能绕过门禁写事实」的能力。
//   2. ActorContext 必须绑定签发它的认证器实例，A 实例身份不能操作 B 实例。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pkg from '../../src/index.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';
import { createTestAuthenticator, createUnavailableAuthenticator } from '../../src/authorization/authenticator.mjs';
import { assertTrustedActorContext } from '../../src/authorization/actor-context.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

// ---------------------------------------------------------------------------
// 公开包 API 收敛
// ---------------------------------------------------------------------------

test('PA1：公开包 API 不导出能自签身份或绕过门禁的内部能力', () => {
  const forbidden = [
    'issueActorContext',            // 能自签任意身份
    'assertTrustedActorContext',    // 全局校验，不含实例绑定
    'isTrustedActorContext',
    'actorRefOf',
    'createOrganizationService',    // 未授权的底层写服务
    'createAuthorizationService',
    'createAuthorizedOrganizationService',
    'openOrgStore',                 // 原始数据库对象
    'openToolJournal',
    'createBootstrapChannel',
    'createSimulatedToolRegistry',
    'createToolGateway',
    'createApprovalService',
  ];
  for (const name of forbidden) {
    assert.equal(name in pkg, false, `公开 API 不应导出 ${name}`);
  }
});

test('PA2：公开包 API 保留受控入口与稳定错误码', () => {
  for (const name of ['openCommittee', 'MODES', 'OrgDomainError', 'ORG_ERROR',
    'AuthError', 'AUTH_ERROR', 'ACTION_CATALOG_VERSION', 'POLICY_VERSION']) {
    assert.ok(name in pkg, `公开 API 应保留 ${name}`);
  }
});

test('PA3：package.json exports 不暴露 internal 通配路径', () => {
  const pkgJson = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const keys = Object.keys(pkgJson.exports ?? {});
  assert.deepEqual(keys, ['.'], `exports 只应有 "."，实际 ${JSON.stringify(keys)}`);
  for (const key of keys) {
    assert.equal(key.includes('*'), false, `exports 不应含通配：${key}`);
  }
});

// ---------------------------------------------------------------------------
// __internal 只在 test_only 出现
// ---------------------------------------------------------------------------

test('PA4：production_locked 不返回 __internal', (t) => {
  const dir = tmpDir(t, 'committee-pa4-');
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });
  assert.equal(c.mode, MODES.PRODUCTION_LOCKED);
  assert.equal('__internal' in c, false, '生产模式不得存在 __internal 属性');
  assert.equal(c.__internal, undefined);
});

test('PA5：production_locked 不返回原始 store / org / journal', (t) => {
  const dir = tmpDir(t, 'committee-pa5-');
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });
  // 这些是底层可写对象：暴露就等于绕过全部门禁
  for (const key of ['store', 'org', 'journal', 'approvals', 'registry', 'runStore']) {
    assert.equal(key in c, false, `生产模式不应暴露 ${key}`);
  }
});

test('PA5b：auth 门面只暴露流程，不暴露底层 store', (t) => {
  const dir = tmpDir(t, 'committee-pa5b-');
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  // 认证流程入口必须存在（否则无法登录）
  assert.equal(typeof c.auth.beginAuthentication, 'function');
  assert.equal(typeof c.auth.completeAuthentication, 'function');
  assert.equal(typeof c.auth.getRootStatus, 'function');

  // 但底层对象与写能力不得直接暴露
  assert.equal('store' in c.auth, false);
  assert.equal('authStore' in c.auth, false);
  assert.equal('db' in c.auth, false);

  // 管理操作必须要求 actorContext（不能无参调用）
  assert.throws(() => c.auth.listCredentials(),
    (e) => e.code === 'AUTH_ACTOR_CONTEXT_REQUIRED' || e.code === 'AUTH_POLICY_DENIED'
      || e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('PA6：test_only 才提供 __internal，且带明确标记', (t) => {
  const dir = tmpDir(t, 'committee-pa6-');
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });
  assert.ok(c.__internal, 'test_only 应提供 __internal');
  assert.ok(c.__internal.store, '测试需要底层 store 做完整性检查');
  // 故障注入钩子只存在于测试模式
  for (const hook of ['expireApprovalForTests', 'setPermitTtlForTests', 'breakJournalForTests']) {
    assert.equal(typeof c.__internal[hook], 'function', `测试钩子缺失：${hook}`);
  }
});

// ---------------------------------------------------------------------------
// Authenticator 实例绑定
// ---------------------------------------------------------------------------

test('AB1：A 实例签发的上下文不能被 B 实例接受', async (t) => {
  const dirA = tmpDir(t, 'committee-ab1a-');
  const dirB = tmpDir(t, 'committee-ab1b-');
  const a = openCommittee({ file: path.join(dirA, 'org.db'), mode: MODES.TEST_ONLY });
  const b = openCommittee({ file: path.join(dirB, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { a.close(); } catch { /* */ } try { b.close(); } catch { /* */ } });

  const ctxFromA = await a.authenticator.authenticate({ principalId: 'p-x' });

  // 全局校验会通过（确实是某个认证器签发的）
  assert.doesNotThrow(() => assertTrustedActorContext(ctxFromA));

  // 但 B 实例必须拒绝
  assert.throws(() => b.authenticator.assertContext(ctxFromA),
    (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');

  // 通过 B 的命令入口也必须拒绝
  assert.throws(() => b.commands.registerPrincipal(ctxFromA, {
    principalId: 'p-y', kind: 'agent', displayName: 'Y',
  }), (e) => ['AUTH_ACTOR_CONTEXT_FORGED', 'AUTH_ACTOR_CONTEXT_REQUIRED'].includes(e.code));
});

test('AB2：本实例签发的上下文能被本实例接受', async (t) => {
  const dir = tmpDir(t, 'committee-ab2-');
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* */ } });
  const ctx = await c.authenticator.authenticate({ principalId: 'p-x' });
  assert.doesNotThrow(() => c.authenticator.assertContext(ctx));
});

test('AB3：伪造 testOnly:true 的对象不被识别为系统认证器', (t) => {
  const dir = tmpDir(t, 'committee-ab3-');
  const forged = {
    providerId: 'test-synthetic',
    mode: 'test_only',
    testOnly: true,
    async authenticate({ principalId }) { return { principalId }; },
    async verify() { return true; },
    async revoke() { return true; },
    assertContext(ctx) { return ctx; },
  };
  assert.throws(() => openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, authenticator: forged,
  }), (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('AB4：生产模式不接受外部注入的自定义认证器', (t) => {
  const dir = tmpDir(t, 'committee-ab4-');
  const fakeProduction = {
    providerId: 'fake-real',
    mode: 'production',
    testOnly: false,
    async authenticate() { return { principalId: 'root' }; },
    async verify() { return true; },
    async revoke() { return true; },
    assertContext(ctx) { return ctx; },
  };
  assert.throws(() => openCommittee({
    file: path.join(dir, 'org.db'), authenticator: fakeProduction,
  }), (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('AB5：生产锁定认证器永远拒绝 assertContext', () => {
  const auth = createUnavailableAuthenticator();
  assert.throws(() => auth.assertContext({ principalId: 'root', sessionId: 's', expiresAtMs: Date.now() + 60000 }),
    (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('AB6：撤销会话后立即失效', async (t) => {
  const dir = tmpDir(t, 'committee-ab6-');
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* */ } });
  const ctx = await c.authenticator.authenticate({ principalId: 'p-x' });
  assert.doesNotThrow(() => c.authenticator.assertContext(ctx));
  await c.authenticator.revoke(ctx);
  assert.throws(() => c.authenticator.assertContext(ctx),
    (e) => ['AUTH_ACTOR_CONTEXT_REVOKED', 'AUTH_ACTOR_CONTEXT_FORGED'].includes(e.code));
});

test('AB7：过期上下文立即失效', async (t) => {
  const dir = tmpDir(t, 'committee-ab7-');
  let clock = 1_000_000;
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, now: () => clock,
  });
  t.after(() => { try { c.close(); } catch { /* */ } });
  const ctx = await c.authenticator.authenticate({ principalId: 'p-x' });
  clock += 10 * 60 * 1000; // 超过 5 分钟 TTL
  assert.throws(() => c.authenticator.assertContext(ctx),
    (e) => e.code === 'AUTH_ACTOR_CONTEXT_EXPIRED');
});

test('AB8：同一 TestAuthenticator 实例签发的上下文互通（对照 AB1）', async () => {
  const auth = createTestAuthenticator();
  const ctx = await auth.authenticate({ principalId: 'p-x' });
  assert.doesNotThrow(() => auth.assertContext(ctx));
});

// ---------------------------------------------------------------------------
// 未授权操作不写事件
// ---------------------------------------------------------------------------

test('PA7：生产模式未授权命令不产生组织事件', (t) => {
  const dir = tmpDir(t, 'committee-pa7-');
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  t.after(() => { try { c.close(); } catch { /* */ } });
  // 生产模式没有任何可用身份，命令必须拒绝
  assert.throws(() => c.commands.registerPrincipal(null, {
    principalId: 'p-x', kind: 'agent', displayName: 'X',
  }));
  // 且不暴露任何可读事件流的入口
  assert.equal('__internal' in c, false);
});

test('PA8：test_only 下未授权命令也不写事件', async (t) => {
  const dir = tmpDir(t, 'committee-pa8-');
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const ctx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const before = c.__internal.store.readAllEvents().length;
  // 无 Mandate 的主体试图写
  const other = await c.authenticator.authenticate({ principalId: 'p-nobody' });
  assert.throws(() => c.commands.registerPrincipal(other, {
    principalId: 'p-y', kind: 'agent', displayName: 'Y',
  }));
  assert.equal(c.__internal.store.readAllEvents().length, before, '被拒绝的命令不得留下事件');
  void ctx;
});

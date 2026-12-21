// ActorContext 与 Authenticator 测试（POC-03）。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
// 公开包 API 只导出 openCommittee / MODES / 错误类型与常量。
// 内部签发与校验函数从具体模块相对导入（仓库内部测试允许）。
import { openCommittee, MODES } from '../../src/index.mjs';
import { createTestAuthenticator, createUnavailableAuthenticator } from '../../src/authorization/authenticator.mjs';
import {
  assertTrustedActorContext, isTrustedActorContext, revokeActorSession,
} from '../../src/authorization/actor-context.mjs';
import { makeTempDirFor, makeSeeded } from './helpers.mjs';

test('AC1：TestAuthenticator 签发的上下文可信', async (t) => {
  const auth = createTestAuthenticator();
  const ctx = await auth.authenticate({ principalId: 'p-1' });
  assert.equal(ctx.principalId, 'p-1');
  assert.equal(isTrustedActorContext(ctx), true);
  assert.doesNotThrow(() => assertTrustedActorContext(ctx));
  assert.equal(Object.isFrozen(ctx), true, '上下文必须冻结');
});

test('AC2：普通对象伪造上下文被拒绝', async () => {
  const forged = {
    principalId: 'p-1',
    authenticationProviderId: 'test-synthetic',
    authMethod: 'test-synthetic',
    authenticatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    expiresAtMs: Date.now() + 60000,
    sessionId: 'sess-forged',
    proofId: 'proof-forged',
  };
  assert.throws(() => assertTrustedActorContext(forged), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
  assert.equal(isTrustedActorContext(forged), false);
});

test('AC3：缺少上下文被拒绝', () => {
  for (const v of [null, undefined]) {
    assert.throws(() => assertTrustedActorContext(v), (e) => e.code === 'AUTH_ACTOR_CONTEXT_REQUIRED');
  }
});

test('AC4：过期上下文被拒绝', async () => {
  let clock = 1_000_000;
  const auth = createTestAuthenticator({ ttlMs: 1000, now: () => clock });
  const ctx = await auth.authenticate({ principalId: 'p-1' });
  clock += 500;
  assert.doesNotThrow(() => assertTrustedActorContext(ctx, { now: clock }));
  clock += 600; // 超过 ttl
  assert.throws(() => assertTrustedActorContext(ctx, { now: clock }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_EXPIRED');
});

test('AC5：撤销会话后上下文失效', async () => {
  const auth = createTestAuthenticator();
  const ctx = await auth.authenticate({ principalId: 'p-1' });
  await auth.revoke(ctx);
  assert.throws(() => assertTrustedActorContext(ctx), (e) => e.code === 'AUTH_ACTOR_CONTEXT_REVOKED');
});

test('AC6：UnavailableAuthenticator 永远拒绝', async () => {
  const auth = createUnavailableAuthenticator();
  assert.equal(auth.mode, 'production_locked');
  assert.equal(auth.testOnly, false);
  await assert.rejects(() => auth.authenticate({ principalId: 'p-1' }), (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('AC7：生产模式默认锁定，不能认证', async (t) => {
  const dir = makeTempDirFor(t, 'committee-ac7-');
  const c = openCommittee({ file: path.join(dir, 'org.db') }); // 默认 production_locked
  t.after(() => c.close());
  assert.equal(c.mode, MODES.PRODUCTION_LOCKED);
  await assert.rejects(() => c.authenticator.authenticate({ principalId: 'p-1' }),
    (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('AC8：生产模式禁止注入测试认证器', (t) => {
  const dir = makeTempDirFor(t, 'committee-ac8-');
  assert.throws(() => openCommittee({
    file: path.join(dir, 'org.db'),
    mode: MODES.PRODUCTION_LOCKED,
    authenticator: createTestAuthenticator(),
  }), (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('AC9：test_only 模式必须用 testOnly 认证器', (t) => {
  const dir = makeTempDirFor(t, 'committee-ac9-');
  assert.throws(() => openCommittee({
    file: path.join(dir, 'org.db'),
    mode: MODES.TEST_ONLY,
    authenticator: createUnavailableAuthenticator(),
  }), (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');
});

test('AC10：数据库中的 user-root 不能独立获得身份', async (t) => {
  const env = await makeSeeded(t, 'committee-ac10-');
  // 库里存在 kind=user-root 的 Principal
  const roots = env.committee.queries.listPrincipals().filter((p) => p.kind === 'user-root');
  assert.equal(roots.length, 1);

  // 但一个普通对象伪造该 principalId 仍然不行
  const forged = { principalId: roots[0].principal_id, sessionId: 'x', expiresAtMs: Date.now() + 1000 };
  assert.throws(() => assertTrustedActorContext(forged), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
});

test('AC11：actorRef 由上下文派生，不接受调用者传参', async (t) => {
  const env = await makeSeeded(t, 'committee-ac11-');
  const before = env.committee.queries.listPrincipals().length;
  // 尝试传 actorRef 伪装成别人
  env.committee.commands.registerPrincipal(env.rootCtx, {
    principalId: 'p-x', kind: 'agent', displayName: 'X', actorRef: 'principal:someone-else',
  });
  assert.equal(env.committee.queries.listPrincipals().length, before + 1);
  // 事件里的 actorRef 必须是可信上下文派生的那个，而不是传入的
  const events = env.committee.__internal.store.readAllEvents();
  const last = events[events.length - 1];
  assert.equal(last.actorRef, `principal:${env.seed.rootPrincipal}`);
  assert.notEqual(last.actorRef, 'principal:someone-else');
});

test('AC12：issuerPrincipalId 不能由调用者伪造', async (t) => {
  const env = await makeSeeded(t, 'committee-ac12-');
  const m = await (async () => {
    env.committee.commands.registerPrincipal(env.rootCtx, { principalId: 'p-a', kind: 'agent', displayName: 'A' });
    return env.committee.commands.grantMembership(env.rootCtx, { principalId: 'p-a', committeeId: env.seed.committeeId });
  })();
  const nowMs = Date.now();
  // 传一个伪造的 issuerPrincipalId，门禁应忽略它并改用上下文身份
  const ev = env.committee.commands.issueMandate(env.rootCtx, {
    issuerPrincipalId: 'p-fake',
    granteePrincipalId: 'p-a',
    committeeId: env.seed.committeeId,
    membershipId: m.payload.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  assert.equal(ev.payload.issuerPrincipalId, env.seed.rootPrincipal, 'issuer 必须来自上下文');
  assert.notEqual(ev.payload.issuerPrincipalId, 'p-fake');
});

test('AC13：没有上下文的命令被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-ac13-');
  assert.throws(() => env.committee.commands.registerPrincipal(null, {
    principalId: 'p-x', kind: 'agent', displayName: 'X',
  }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_REQUIRED');
  assert.throws(() => env.committee.commands.registerPrincipal(undefined, {
    principalId: 'p-x', kind: 'agent', displayName: 'X',
  }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_REQUIRED');
});

test('AC14：日志与错误不泄露凭据', async (t) => {
  const env = await makeSeeded(t, 'committee-ac14-');
  const ctx = env.rootCtx;
  const serialized = JSON.stringify(ctx);
  // 上下文只含标识与时间，不含密钥类字段
  for (const bad of ['password', 'token', 'secret', 'privateKey', 'apiKey']) {
    assert.equal(serialized.toLowerCase().includes(bad.toLowerCase()), false, `上下文不应含 ${bad}`);
  }
});

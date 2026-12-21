// Mandate 测试（POC-03）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSeeded, makeMember, issueToolMandate } from './helpers.mjs';

test('MD1：有效 Mandate 签发与读取', async (t) => {
  const env = await makeSeeded(t, 'committee-md1-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const ev = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: m.principalId, membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  const mandate = env.committee.queries.getMandate(ev.payload.mandateId);
  assert.equal(mandate.granteePrincipalId, 'p-a');
  assert.equal(mandate.status, 'active');
  assert.deepEqual(mandate.actions, ['tool.invoke.read']);
  assert.deepEqual(mandate.toolIds, ['demo.read']);
  assert.equal(mandate.delegable, false);
  assert.equal(mandate.maxDelegationDepth, 0);
});

test('MD2：不存在的 grantee Principal 被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md2-');
  assert.throws(() => issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'no-such', membershipId: env.seed.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  }), (e) => e.code === 'AUTH_PRINCIPAL_MISSING');
});

test('MD3：不存在的 Membership 被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md3-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  assert.throws(() => issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: m.principalId, membershipId: 'no-such',
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  }), (e) => e.code === 'AUTH_MEMBERSHIP_MISSING');
});

test('MD4：Membership 不属于被授权者时拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md4-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  await makeMember(t, env, { principalId: 'p-b' });
  assert.throws(() => issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-b', membershipId: m.membershipId, // 用的是 a 的 membership
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  }), (e) => e.code === 'AUTH_MANDATE_MEMBERSHIP_MISMATCH');
});

test('MD5：过期时间早于开始时间被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md5-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  assert.throws(() => env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: m.principalId,
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: [], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 1000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs - 1000).toISOString(),
  }), (e) => e.code === 'AUTH_MANDATE_INVALID_DURATION');
});

test('MD6：超过 30 天上限被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md6-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  assert.throws(() => env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: m.principalId,
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: [], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 1000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 31 * 24 * 3600 * 1000).toISOString(),
  }), (e) => e.code === 'AUTH_MANDATE_INVALID_DURATION');
});

test('MD7：未知 action 被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md7-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  assert.throws(() => issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: m.principalId, membershipId: m.membershipId,
    actions: ['tool.invoke.hack'], toolIds: ['demo.read'],
  }), (e) => e.code === 'AUTH_UNKNOWN_ACTION');
});

test('MD8：系统保护动作不能写入 Mandate', async (t) => {
  const env = await makeSeeded(t, 'committee-md8-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  assert.throws(() => issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: m.principalId, membershipId: m.membershipId,
    actions: ['system.root.initialize'], toolIds: [],
  }), (e) => e.code === 'AUTH_SYSTEM_GUARDED_ACTION' || e.code === 'AUTH_UNKNOWN_ACTION');
});

test('MD9：resourceScope 不允许通配符', async (t) => {
  const env = await makeSeeded(t, 'committee-md9-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  assert.throws(() => env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: m.principalId,
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['*'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 1000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 3600000).toISOString(),
  }), (e) => e.code === 'ORG_INVALID_INPUT');
});

test('MD10：constraints 未知字段被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md10-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  assert.throws(() => env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: m.principalId,
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: [], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 1000, maxOutputBytes: 1024, networkAllowed: false, backdoor: true },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 3600000).toISOString(),
  }), (e) => e.code === 'ORG_INVALID_INPUT');
});

test('MD11：networkAllowed=true 被拒绝（本阶段禁网络）', async (t) => {
  const env = await makeSeeded(t, 'committee-md11-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  assert.throws(() => env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: m.principalId,
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: [], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 1000, maxOutputBytes: 1024, networkAllowed: true },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 3600000).toISOString(),
  }), (e) => e.code === 'ORG_INVALID_INPUT');
});

test('MD12：撤销后立即失效', async (t) => {
  const env = await makeSeeded(t, 'committee-md12-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const ev = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: m.principalId, membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  env.committee.commands.revokeMandate(env.rootCtx, { mandateId: ev.payload.mandateId });
  assert.equal(env.committee.queries.getMandate(ev.payload.mandateId).status, 'revoked');
});

test('MD13：撤销不存在的 Mandate 被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md13-');
  assert.throws(() => env.committee.commands.revokeMandate(env.rootCtx, { mandateId: 'no-such' }),
    (e) => e.code === 'AUTH_MANDATE_NOT_FOUND');
});

test('MD14：重复撤销被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md14-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const ev = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: m.principalId, membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  env.committee.commands.revokeMandate(env.rootCtx, { mandateId: ev.payload.mandateId });
  assert.throws(() => env.committee.commands.revokeMandate(env.rootCtx, { mandateId: ev.payload.mandateId }),
    (e) => e.code === 'AUTH_MANDATE_REVOKED');
});

test('MD15：重建 Projection 后授权状态一致', async (t) => {
  const env = await makeSeeded(t, 'committee-md15-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const ev = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: m.principalId, membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  const before = env.committee.queries.getMandate(ev.payload.mandateId);
  env.committee.__internal.rebuildOrgProjection();
  const after = env.committee.queries.getMandate(ev.payload.mandateId);
  assert.deepEqual(after, before);
  assert.equal(env.committee.queries.checkOrganizationIntegrity().projection.ok, true);
});

test('MD16：重复 mandateId 被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md16-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  const base = {
    granteePrincipalId: m.principalId,
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: [], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 1000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 3600000).toISOString(),
    mandateId: 'mnd-fixed',
  };
  env.committee.commands.issueMandate(env.rootCtx, base);
  assert.throws(() => env.committee.commands.issueMandate(env.rootCtx, base),
    (e) => e.code === 'AUTH_MANDATE_INVALID_FIELDS' || e.code === 'ORG_EVENT_ID_CONFLICT' || e.code === 'ORG_IDEMPOTENCY_CONFLICT');
});

test('MD17：delegable=false 但 maxDelegationDepth>0 被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-md17-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  assert.throws(() => env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: m.principalId,
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: [], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 1000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 3600000).toISOString(),
    delegable: false,
    maxDelegationDepth: 3,
  }), (e) => e.code === 'AUTH_MANDATE_INVALID_FIELDS');
});

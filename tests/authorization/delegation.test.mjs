// Delegation 测试（POC-03）：重点验证「不得扩权」的 18 条。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSeeded, makeMember, issueToolMandate } from './helpers.mjs';

// 委派人必须同时被授权「可以委派」这个动作本身（默认拒绝，不给就不行）
const WIDE = {
  actions: ['tool.invoke.read', 'tool.invoke.write', 'authorization.delegation.create', 'authorization.delegation.revoke'],
  toolIds: ['demo.read', 'demo.write'],
  constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
};

async function setup(t, prefix) {
  const env = await makeSeeded(t, prefix);
  const a = await makeMember(t, env, { principalId: 'p-a' });
  const b = await makeMember(t, env, { principalId: 'p-b' });
  const parent = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: a.principalId, membershipId: a.membershipId,
    actions: WIDE.actions, toolIds: WIDE.toolIds, constraints: WIDE.constraints,
    delegable: true, maxDelegationDepth: 2, expiresInMs: 7200000,
  });
  return { env, a, b, parentMandateId: parent.payload.mandateId };
}

function childInput(b, overrides = {}) {
  const nowMs = Date.now();
  return {
    sourceMandateId: overrides.sourceMandateId,
    delegatorPrincipalId: overrides.delegatorPrincipalId,
    delegateePrincipalId: b.principalId,
    child: {
      membershipId: b.membershipId,
      actions: ['tool.invoke.read'],
      toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: ['internal'] },
      constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 1800000).toISOString(),
      delegable: false,
      maxDelegationDepth: 0,
      ...(overrides.child ?? {}),
    },
  };
}

test('DG1：正常子集委派成功，生成 Delegation 与子 Mandate', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg1-');
  const r = env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, { sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId }),
  });
  assert.ok(r.delegation.payload.delegationId);
  assert.ok(r.childMandate.payload.mandateId);

  const child = env.committee.queries.getMandate(r.childMandate.payload.mandateId);
  assert.equal(child.granteePrincipalId, 'p-b');
  assert.equal(child.parentMandateId, parentMandateId);
  assert.equal(child.delegationId, r.delegation.payload.delegationId);
  assert.deepEqual(child.actions, ['tool.invoke.read']);

  const chain = env.committee.queries.getMandateChain(child.mandateId);
  assert.equal(chain.length, 2);
});

test('DG2：actions 扩大被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg2-');
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, {
      sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId,
      child: { actions: ['tool.invoke.read', 'tool.invoke.process'], toolIds: ['demo.read'] },
    }),
  }), (e) => e.code === 'AUTH_DELEGATION_SCOPE_EXPANDED');
});

test('DG3：toolIds 扩大被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg3-');
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, {
      sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId,
      child: { toolIds: ['demo.read', 'demo.process'] },
    }),
  }), (e) => e.code === 'AUTH_DELEGATION_SCOPE_EXPANDED');
});

test('DG4：resourceScope 扩大被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg4-');
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, {
      sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId,
      child: { resourceScope: { resourceTypes: ['demo', 'secret'], resourceIds: [], dataDomains: ['internal'] } },
    }),
  }), (e) => e.code === 'AUTH_DELEGATION_SCOPE_EXPANDED');
});

test('DG5：风险等级提高被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg5-');
  // 先把父授权风险降到 low，再试图委派 medium
  const lowParent = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: a.principalId, membershipId: a.membershipId,
    actions: ['tool.invoke.read', 'authorization.delegation.create'], toolIds: ['demo.read'],
    constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
    delegable: true, maxDelegationDepth: 2,
  });
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, {
      sourceMandateId: lowParent.payload.mandateId, delegatorPrincipalId: a.principalId,
      child: {
        actions: ['tool.invoke.read'], toolIds: ['demo.read'],
        constraints: { maxRisk: 'medium', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
      },
    }),
  }), (e) => e.code === 'AUTH_DELEGATION_RISK_ESCALATED');
});

test('DG6：有效期超出父授权被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg6-');
  const farFuture = new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString();
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, {
      sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId,
      child: { expiresAt: farFuture },
    }),
  }), (e) => e.code === 'AUTH_DELEGATION_TIME_EXPANDED');
});

test('DG7：父授权 delegable=false 被拒绝', async (t) => {
  const { env, a, b } = await setup(t, 'committee-dg7-');
  const nonDelegable = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: a.principalId, membershipId: a.membershipId,
    actions: ['tool.invoke.read', 'authorization.delegation.create'], toolIds: ['demo.read'],
    delegable: false, maxDelegationDepth: 0,
  });
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, {
      sourceMandateId: nonDelegable.payload.mandateId, delegatorPrincipalId: a.principalId,
    }),
  }), (e) => e.code === 'AUTH_DELEGATION_NOT_DELEGABLE');
});

test('DG8：委派人不是父 Mandate 的被授权者被拒绝', async (t) => {
  const { env, b, parentMandateId } = await setup(t, 'committee-dg8-');
  // b 试图用 a 的授权委派
  assert.throws(() => env.committee.commands.createDelegation(b.ctx, {
    ...childInput(b, { sourceMandateId: parentMandateId, delegatorPrincipalId: 'p-a' }),
  }), (e) => ['AUTH_DELEGATION_DELEGATOR_NOT_GRANTEE', 'AUTH_POLICY_DENIED'].includes(e.code));
});

test('DG8b：绕过门禁直调领域层时，非 grantee 委派被领域规则拒绝', async (t) => {
  const { env, parentMandateId } = await setup(t, 'committee-dg8b-');
  // 加一个第三方 c，避免触发「委派给自己」
  const c = await makeMember(t, env, { principalId: 'p-c' });
  // 直接调用领域服务（不经门禁），验证领域层自身的委派人校验：
  // b 不是父授权的 grantee，却试图以自己名义委派
  assert.throws(() => env.committee.__internal.auth.createDelegation({
    sourceMandateId: parentMandateId,
    delegatorPrincipalId: 'p-b',
    delegateePrincipalId: c.principalId,
    child: {
      membershipId: c.membershipId,
      actions: ['tool.invoke.read'], toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: ['internal'] },
      constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600000).toISOString(),
      delegable: false, maxDelegationDepth: 0,
    },
    actorRef: 'test',
  }), (e) => e.code === 'AUTH_DELEGATION_DELEGATOR_NOT_GRANTEE');
});

test('DG9：委派给自己被拒绝', async (t) => {
  const { env, a, parentMandateId } = await setup(t, 'committee-dg9-');
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(a, { sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId }),
  }), (e) => e.code === 'AUTH_DELEGATION_SELF');
});

test('DG10：跨委员会委派被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg10-');
  // 建第二个委员会并把 b 加进去
  const sub = env.committee.commands.createCommittee(env.rootCtx, {
    name: '另一个委员会', parentCommitteeId: env.seed.committeeId,
  }).payload.committeeId;
  env.committee.commands.grantMembership(env.rootCtx, { principalId: 'p-b', committeeId: sub });
  const bSubMembership = env.committee.queries.listPrincipalMemberships('p-b')
    .find((m) => m.committee_id === sub && m.status === 'active').membership_id;

  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, {
      sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId,
      child: { membershipId: bSubMembership },
    }),
  }), (e) => e.code === 'AUTH_DELEGATION_COMMITTEE_MISMATCH' || e.code === 'AUTH_MANDATE_COMMITTEE_MISMATCH');
});

test('DG11：父授权撤销后所有后代失效', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg11-');
  const r = env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, { sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId }),
  });
  const childId = r.childMandate.payload.mandateId;

  env.committee.commands.revokeMandate(env.rootCtx, { mandateId: parentMandateId });

  assert.equal(env.committee.queries.getMandate(parentMandateId).status, 'revoked');
  assert.equal(env.committee.queries.getMandate(childId).status, 'revoked', '子授权必须一并失效');
});

test('DG12：委派撤销时子授权及后代失效', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg12-');
  const r = env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, { sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId }),
  });
  const delegationId = r.delegation.payload.delegationId;
  const childId = r.childMandate.payload.mandateId;

  env.committee.commands.revokeDelegation(a.ctx, { delegationId });

  assert.equal(env.committee.queries.getDelegation(delegationId).status, 'revoked');
  assert.equal(env.committee.queries.getMandate(childId).status, 'revoked');
});

test('DG13：重建后不出现 active child / revoked parent', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg13-');
  env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, { sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId }),
  });
  env.committee.commands.revokeMandate(env.rootCtx, { mandateId: parentMandateId });

  env.committee.__internal.rebuildOrgProjection();
  const mandates = env.committee.queries.listMandates();
  const byId = new Map(mandates.map((m) => [m.mandateId, m]));
  for (const m of mandates) {
    if (m.status !== 'active') continue;
    let cursor = m.parentMandateId;
    while (cursor) {
      const parent = byId.get(cursor);
      assert.ok(parent, `父授权缺失：${cursor}`);
      assert.equal(parent.status, 'active', `出现 active 子而 revoked 父：${m.mandateId}`);
      cursor = parent.parentMandateId;
    }
  }
});

test('DG14：委派深度超限被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg14-');
  // 父 maxDelegationDepth=2，先做一层
  const r1 = env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, { sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId }),
  });
  const childId = r1.childMandate.payload.mandateId;

  // b 再委派给 a：子授权 delegable=false，应被拒绝
  const aMembership = env.committee.queries.listPrincipalMemberships('p-a')
    .find((m) => m.committee_id === env.seed.committeeId && m.status === 'active').membership_id;
  assert.throws(() => env.committee.commands.createDelegation(b.ctx, {
    sourceMandateId: childId,
    delegatorPrincipalId: 'p-b',
    delegateePrincipalId: 'p-a',
    child: {
      membershipId: aMembership,
      actions: ['tool.invoke.read'], toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: ['internal'] },
      constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 1000000).toISOString(),
      delegable: false, maxDelegationDepth: 0,
    },
  }), (e) => ['AUTH_DELEGATION_NOT_DELEGABLE', 'AUTH_POLICY_DENIED', 'AUTH_DELEGATION_DEPTH_EXCEEDED'].includes(e.code));
});

test('DG15：委派人 Membership 撤销后被拒绝', async (t) => {
  const { env, a, b, parentMandateId } = await setup(t, 'committee-dg15-');
  env.committee.commands.revokeMembership(env.rootCtx, { membershipId: a.membershipId });
  assert.throws(() => env.committee.commands.createDelegation(a.ctx, {
    ...childInput(b, { sourceMandateId: parentMandateId, delegatorPrincipalId: a.principalId }),
  }), (e) => ['AUTH_MANDATE_CHAIN_INVALID', 'AUTH_MEMBERSHIP_INACTIVE', 'AUTH_MANDATE_REVOKED', 'AUTH_POLICY_DENIED'].includes(e.code));
});

test('DG16：撤销不存在的委派被拒绝', async (t) => {
  const { env, a } = await setup(t, 'committee-dg16-');
  assert.throws(() => env.committee.commands.revokeDelegation(a.ctx, { delegationId: 'no-such' }),
    (e) => e.code === 'AUTH_DELEGATION_NOT_FOUND');
});

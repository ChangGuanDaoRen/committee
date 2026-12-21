// API Boundary 安全测试（POC-07）。
//
// 守的是 POC-06 的真实缺陷：Server 直接读 __internal，用「是委员会成员」
// 代替完整读取授权。这里逐条验证修复后的行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

const READ_ACTIONS = [
  'organization.committee.read', 'organization.principal.read',
  'organization.membership.read', 'organization.role.read',
  'authorization.mandate.read', 'authorization.delegation.read',
  'governance.meeting.read', 'governance.proposal.read',
  'governance.vote.read', 'governance.decision.read', 'governance.minutes.read',
  'runtime.run.read', 'runtime.run.result.read', 'runtime.run.artifact.read',
  'audit.tool-invocation.read',
];

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

async function setup(t, prefix, { actions = READ_ACTIONS, memberCount = 2 } = {}) {
  const dir = tmp(t, prefix);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const members = [];
  for (let i = 1; i <= memberCount; i += 1) {
    const principalId = `p${i}`;
    c.commands.registerPrincipal(rootCtx, { principalId, kind: 'agent', displayName: `P${i}` });
    const membershipId = c.commands.grantMembership(rootCtx, {
      principalId, committeeId: seed.committeeId,
    }).payload.membershipId;
    const mandate = c.commands.issueMandate(rootCtx, {
      granteePrincipalId: principalId,
      committeeId: seed.committeeId,
      membershipId,
      actions,
      toolIds: [],
      // 不声明 dataDomains：本组测试聚焦 action/committee 边界，
      // dataDomains 语义由 AB11 单独验证（避免每个查询都要带 dataDomains）
      resourceScope: {
        resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [],
        dataDomains: [],
      },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 3600000).toISOString(),
    });
    members.push({
      principalId, membershipId, mandateId: mandate.payload.mandateId,
      ctx: await c.authenticator.authenticate({ principalId }),
    });
  }
  return { c, dir, seed, rootCtx, members };
}

// ---- 源码级边界 ----

test('AB1：Server API 不访问 __internal', () => {
  const file = path.resolve('src/server/api/index-api.mjs');
  const src = fs.readFileSync(file, 'utf8');
  // 去掉注释行后再检查
  const code = src.split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
  assert.equal(code.includes('__internal'), false, 'Server API 不得访问 __internal');
  assert.equal(/\.store\b/.test(code), false, 'Server API 不得直接访问 store');
  assert.equal(/runStore\./.test(code), false, 'Server API 不得直接访问 runStore');
  assert.equal(/journal\./.test(code), false, 'Server API 不得直接访问 journal');
});

test('AB2：Query Facade 不返回底层对象', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-ab2-');
  const r = c.queries.organization.listMemberships(members[0].ctx, {
    committeeId: seed.committeeId,
  });
  assert.ok(Array.isArray(r));
  const serialized = JSON.stringify(r);
  for (const bad of ['__internal', 'DatabaseSync', 'appendEvent', 'readSnapshot']) {
    assert.equal(serialized.includes(bad), false, `查询结果不得含 ${bad}`);
  }
});

test('AB3：公开 queries 不含原始 store/journal 引用', async (t) => {
  const { c } = await setup(t, 'committee-ab3-');
  // 正式 queries 对象上不应有 store / journal / runStore
  for (const key of ['store', 'journal', 'runStore', 'adapterRegistry', 'ruleRegistry']) {
    assert.equal(key in c.queries, false, `queries 不应暴露 ${key}`);
  }
});

// ---- 授权语义 ----

test('AB4：无 ActorContext 拒绝', async (t) => {
  const { c, seed } = await setup(t, 'committee-ab4-');
  assert.throws(() => c.queries.organization.listMemberships(null, {
    committeeId: seed.committeeId,
  }), (e) => ['AUTH_ACTOR_CONTEXT_REQUIRED', 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED'].includes(e.code));
});

test('AB5：伪造 ActorContext 拒绝', async (t) => {
  const { c, seed } = await setup(t, 'committee-ab5-');
  const forged = { principalId: 'p1', sessionId: 'x', expiresAtMs: Date.now() + 60000 };
  assert.throws(() => c.queries.organization.listMemberships(forged, {
    committeeId: seed.committeeId,
  }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
});

test('AB6：Membership 不等于读取授权（核心修复）', async (t) => {
  // 有 Membership 但**没有**任何 read action
  const { c, seed, members } = await setup(t, 'committee-ab6-', {
    actions: ['tool.invoke.read'],
  });
  // 该主体确实是委员会有效成员
  const snap = c.__internal.store.readSnapshot();
  const isMember = snap.memberships.some(
    (m) => m.principal_id === members[0].principalId
      && m.committee_id === seed.committeeId && m.status === 'active',
  );
  assert.equal(isMember, true, '前置条件：确实是有效成员');

  // 但没有 read Mandate → 必须拒绝
  assert.throws(() => c.queries.organization.listMemberships(members[0].ctx, {
    committeeId: seed.committeeId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED', 'Membership 不得代替读取授权');
});

test('AB7：缺 committeeId 拒绝', async (t) => {
  const { c, members } = await setup(t, 'committee-ab7-');
  assert.throws(() => c.queries.organization.listMemberships(members[0].ctx, {}),
    (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('AB8：跨委员会拒绝', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-ab8-');
  const other = c.commands.createCommittee(rootCtx, {
    name: '另一个委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;
  c.commands.grantMembership(rootCtx, { principalId: 'p1', committeeId: other });
  // p1 的 read Mandate 属于 seed.committeeId
  assert.throws(() => c.queries.organization.listMemberships(members[0].ctx, {
    committeeId: other,
  }), (e) => e.code === 'AUTH_POLICY_DENIED', '不得读其他委员会');
});

test('AB9：Mandate 撤销即时生效', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-ab9-');
  // 撤销前可读
  assert.doesNotThrow(() => c.queries.organization.listMemberships(members[0].ctx, {
    committeeId: seed.committeeId,
  }));
  c.commands.revokeMandate(rootCtx, { mandateId: members[0].mandateId });
  assert.throws(() => c.queries.organization.listMemberships(members[0].ctx, {
    committeeId: seed.committeeId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('AB10：Mandate 过期即时生效', async (t) => {
  const dir = tmp(t, 'committee-ab10-');
  // 用真实时间建组织（避免 bootstrap 的 validFrom 落在未来），
  // 只在查询阶段推进时钟。
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  let clock = Date.now();
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  c.commands.registerPrincipal(rootCtx, { principalId: 'p1', kind: 'agent', displayName: 'P1' });
  const m = c.commands.grantMembership(rootCtx, {
    principalId: 'p1', committeeId: seed.committeeId,
  }).payload.membershipId;
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'p1', committeeId: seed.committeeId, membershipId: m,
    actions: ['organization.membership.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(clock).toISOString(),
    expiresAt: new Date(clock + 60000).toISOString(),
  });
  const ctx = await c.authenticator.authenticate({ principalId: 'p1' });
  assert.doesNotThrow(() => c.queries.organization.listMemberships(ctx, {
    committeeId: seed.committeeId,
  }));
  // 用未来时间评估，模拟 Mandate 已过期
  clock = Date.now() + 120000;
  const expired = await import('../../src/authorization/policy-evaluator.mjs');
  const snap = c.__internal.store.readSnapshot();
  const decision = expired.evaluateOrganizationPolicy(snap, {
    actorContext: ctx,
    action: 'organization.membership.read',
    resource: { type: 'committee', id: seed.committeeId },
  }, { now: clock });
  assert.equal(decision.outcome, 'deny', 'Mandate 过期后必须拒绝');
  assert.ok(decision.reasonCodes.some((c2) => c2.includes('EXPIRED') || c2.includes('NOT_YET_VALID')
    || c2.includes('POLICY_DENIED')), `理由应含过期：${decision.reasonCodes}`);
});

test('AB11：Data Domain 不匹配拒绝', async (t) => {
  const { c, seed } = await setup(t, 'committee-ab11-', {
    actions: ['organization.membership.read'],
  });
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  c.commands.registerPrincipal(rootCtx, { principalId: 'p9', kind: 'agent', displayName: 'P9' });
  const m9 = c.commands.grantMembership(rootCtx, {
    principalId: 'p9', committeeId: seed.committeeId,
  }).payload.membershipId;
  const now = Date.now();
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'p9', committeeId: seed.committeeId, membershipId: m9,
    actions: ['organization.membership.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: ['public'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  });
  const ctx9 = await c.authenticator.authenticate({ principalId: 'p9' });
  // 授权声明了 dataDomains: ['public']；查询请求 internal → 必须拒绝
  const { evaluateOrganizationPolicy } = await import('../../src/authorization/policy-evaluator.mjs');
  const snap = c.__internal.store.readSnapshot();
  const denied = evaluateOrganizationPolicy(snap, {
    actorContext: ctx9,
    action: 'organization.membership.read',
    resource: { type: 'committee', id: seed.committeeId, dataDomains: ['internal'] },
  });
  assert.equal(denied.outcome, 'deny', 'dataDomains 不匹配必须拒绝');
  // 匹配时允许
  const allowed = evaluateOrganizationPolicy(snap, {
    actorContext: ctx9,
    action: 'organization.membership.read',
    resource: { type: 'committee', id: seed.committeeId, dataDomains: ['public'] },
  });
  assert.equal(allowed.outcome, 'allow');
});

// ---- Runtime / Journal 独立门禁 ----

test('AB12：Runtime 只返回自己的 Run', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-ab12-', {
    actions: [...READ_ACTIONS, 'runtime.run.start'],
  });
  // p1 启动一个 Run（Fake Adapter 在 test_only 下已注册）
  const run = await c.runtime.startRun({
    actorContext: members[0].ctx, runRequestId: 'ab12-req', adapterId: 'fake', text: 'hi',
  });
  assert.ok(run.runId);

  // p1 能读到
  const mine = c.queries.runtime.listRuns(members[0].ctx, { committeeId: seed.committeeId });
  assert.equal(mine.length, 1);

  // p2 不能读到 p1 的 Run
  const theirs = c.queries.runtime.listRuns(members[1].ctx, { committeeId: seed.committeeId });
  assert.equal(theirs.length, 0, '不得看到他人的 Run');
});

test('AB13：Runtime getRun 做 Owner 检查', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-ab13-', {
    actions: [...READ_ACTIONS, 'runtime.run.start'],
  });
  const run = await c.runtime.startRun({
    actorContext: members[0].ctx, runRequestId: 'ab13-req', adapterId: 'fake', text: 'hi',
  });
  assert.throws(() => c.queries.runtime.getRun(members[1].ctx, {
    committeeId: seed.committeeId, runId: run.runId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED', '不得读他人的 Run');
});

test('AB14：Run 读取与 Artifact 读取权限分离', async (t) => {
  // 只给 runtime.run.read，不给 runtime.run.artifact.read
  const { c, seed, members } = await setup(t, 'committee-ab14-', {
    actions: ['organization.committee.read', 'runtime.run.read', 'runtime.run.start'],
  });
  const run = await c.runtime.startRun({
    actorContext: members[0].ctx, runRequestId: 'ab14-req', adapterId: 'fake', text: 'hi',
  });
  assert.doesNotThrow(() => c.queries.runtime.getRun(members[0].ctx, {
    committeeId: seed.committeeId, runId: run.runId,
  }));
  assert.throws(() => c.queries.runtime.listArtifacts(members[0].ctx, {
    committeeId: seed.committeeId, runId: run.runId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED', 'Artifact 需要独立授权');
});

test('AB15：Tool Invocation 只返回自己的', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-ab15-', {
    actions: [...READ_ACTIONS, 'tool.invoke.read'],
  });
  // p1 执行一次工具调用
  await c.gateway.invoke({
    actorContext: members[0].ctx, invocationId: 'ab15-inv', toolId: 'demo.read',
    args: { resourceId: 'doc-1' },
    resource: { type: 'demo', id: 'doc-1' },
  });

  const mine = c.queries.execution.listToolInvocations(members[0].ctx, {
    committeeId: seed.committeeId,
  });
  assert.equal(mine.length, 1);

  const theirs = c.queries.execution.listToolInvocations(members[1].ctx, {
    committeeId: seed.committeeId,
  });
  assert.equal(theirs.length, 0, '不得看到他人的 Tool Invocation');
});

test('AB16：Tool Invocation 不返回参数与结果', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-ab16-', {
    actions: [...READ_ACTIONS, 'tool.invoke.read'],
  });
  await c.gateway.invoke({
    actorContext: members[0].ctx, invocationId: 'ab16-inv', toolId: 'demo.read',
    args: { resourceId: 'secret-resource' },
    resource: { type: 'demo', id: 'secret-resource' },
  });
  const list = c.queries.execution.listToolInvocations(members[0].ctx, {
    committeeId: seed.committeeId,
  });
  const serialized = JSON.stringify(list);
  assert.equal(serialized.includes('secret-resource'), false, '不得返回原始参数');
  assert.equal('args' in (list[0] ?? {}), false);
  assert.equal('result' in (list[0] ?? {}), false);
});

// ---- Dashboard 不泄漏 ----

test('AB17：Dashboard 计数不包含不可读资源', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-ab17-');
  // 建第二个委员会，p1 完全无权
  const other = c.commands.createCommittee(rootCtx, {
    name: '无权限的委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;
  c.commands.grantMembership(rootCtx, { principalId: 'p2', committeeId: other });

  const readable = c.queries.readableCommittees(members[0].ctx);
  assert.equal(readable.length, 1, '不得列出无权访问的委员会');
  assert.notEqual(readable[0].committeeId, other);
  const dash = c.queries.dashboard(members[0].ctx);
  assert.equal(dash.counts.committees, 1, '不得统计无权访问的委员会');
});

test('AB18：Dashboard 无授权时计数为 0', async (t) => {
  const { c, seed, rootCtx } = await setup(t, 'committee-ab18-', { actions: ['tool.invoke.read'] });
  c.commands.registerPrincipal(rootCtx, { principalId: 'p-none', kind: 'agent', displayName: 'N' });
  c.commands.grantMembership(rootCtx, { principalId: 'p-none', committeeId: seed.committeeId });
  const ctx = await c.authenticator.authenticate({ principalId: 'p-none' });
  const dash = c.queries.dashboard(ctx);
  assert.equal(dash.counts.committees, 0);
  assert.equal(dash.counts.activeMandates, 0);
});

// ---- 实例隔离 ----

test('AB19：跨实例 ActorContext 拒绝', async (t) => {
  const { c: a } = await setup(t, 'committee-ab19a-');
  const { c: b, seed: seedB } = await setup(t, 'committee-ab19b-');
  const ctxFromA = await a.authenticator.authenticate({ principalId: 'p1' });
  assert.throws(() => b.queries.organization.listMemberships(ctxFromA, {
    committeeId: seedB.committeeId,
  }), (e) => ['AUTH_ACTOR_CONTEXT_FORGED', 'AUTH_POLICY_DENIED'].includes(e.code));
});

test('AB20：Governance 查询需独立授权', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-ab20-', {
    actions: ['organization.committee.read'], // 有组织读，但没有 governance read
  });
  assert.throws(() => c.queries.governance.listMeetings(members[0].ctx, {
    committeeId: seed.committeeId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED', '治理查询需要独立授权');
});

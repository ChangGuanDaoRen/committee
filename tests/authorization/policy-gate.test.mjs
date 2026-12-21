// Organization Policy Gate 测试（POC-03）：默认拒绝与各种绕过尝试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSeeded, makeMember, issueToolMandate } from './helpers.mjs';
import { evaluateOrganizationPolicy } from '../../src/authorization/policy-evaluator.mjs';

test('PG1：未知 action 默认拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg1-');
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: env.rootCtx, action: 'organization.hack.everything', resource: null,
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_UNKNOWN_ACTION'));
});

test('PG2：系统保护动作一律拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg2-');
  const snap = env.committee.__internal.store.readSnapshot();
  for (const action of ['system.root.initialize', 'system.credentials.configure', 'system.root-charter.activate']) {
    const d = evaluateOrganizationPolicy(snap, { actorContext: env.rootCtx, action, resource: null });
    assert.equal(d.outcome, 'deny');
    assert.ok(d.reasonCodes.includes('AUTH_SYSTEM_GUARDED_ACTION'), `${action} 应被系统保护拒绝`);
  }
});

test('PG3：没有 Mandate 的主体被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg3-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'organization.committee.create', resource: { type: 'committee', id: null },
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_MANDATE_NOT_FOUND'));
});

test('PG4：Mandate 不覆盖 action 时拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg4-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'organization.committee.create', resource: { type: 'committee', id: null },
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_MANDATE_ACTION_NOT_COVERED'));
});

test('PG5：Mandate 不覆盖 toolId 时拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg6-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.write',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_MANDATE_TOOL_NOT_COVERED'));
});

test('PG6：Mandate 不覆盖资源时拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg7-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: 'p-a',
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: ['doc-1'], dataDomains: ['internal'] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-2' },
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_MANDATE_RESOURCE_NOT_COVERED'));
});

test('PG7：风险超上限被拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg8-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: ['tool.invoke.process'], toolIds: ['demo.process'],
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
  });
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.process', toolId: 'demo.process',
    resource: { type: 'demo', id: 'doc-1' }, riskLevel: 'high',
  });
  assert.equal(d.outcome, 'deny');
});

test('PG8：Mandate 过期后立即拒绝', async (t) => {
  const env = await makeSeeded(t, 'committee-pg9-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const nowMs = Date.now();
  const ev = env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: 'p-a',
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 1000).toISOString(),
  });
  const snap = env.committee.__internal.store.readSnapshot();
  // 用「未来时间」评估，模拟已过期
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  }, { now: nowMs + 5000 });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_MANDATE_EXPIRED'));
  void ev;
});

test('PG9：Membership 撤销后不能继续执行', async (t) => {
  const env = await makeSeeded(t, 'committee-pg10-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  env.committee.commands.revokeMembership(env.rootCtx, { membershipId: m.membershipId });

  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny');
});

test('PG10：RoleAssignment 撤销后绑定它的 Mandate 失效', async (t) => {
  const env = await makeSeeded(t, 'committee-pg11-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const roleId = env.committee.commands.defineRole(env.rootCtx, {
    committeeId: env.seed.committeeId, name: '审计员', scope: 'member',
  }).payload.roleDefinitionId;
  const assignmentId = env.committee.commands.assignRole(env.rootCtx, {
    membershipId: m.membershipId, roleDefinitionId: roleId,
  }).payload.roleAssignmentId;

  const nowMs = Date.now();
  env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: 'p-a',
    committeeId: env.seed.committeeId,
    membershipId: m.membershipId,
    basisRoleAssignmentId: assignmentId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });

  let snap = env.committee.__internal.store.readSnapshot();
  let d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'allow');

  env.committee.commands.revokeRoleAssignment(env.rootCtx, { roleAssignmentId: assignmentId });

  snap = env.committee.__internal.store.readSnapshot();
  d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_ROLE_ASSIGNMENT_INACTIVE'));
});

test('PG11：职务名称与 leadership 标签本身不授予权限', async (t) => {
  const env = await makeSeeded(t, 'committee-pg12-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  // 给 p-a 一个 leadership 职务，但不签 Mandate
  const roleId = env.committee.commands.defineRole(env.rootCtx, {
    committeeId: env.seed.committeeId, name: '轮值主席', scope: 'leadership',
  }).payload.roleDefinitionId;
  env.committee.commands.assignRole(env.rootCtx, { membershipId: m.membershipId, roleDefinitionId: roleId });

  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'organization.committee.archive', resource: { type: 'committee', id: env.seed.committeeId },
  });
  assert.equal(d.outcome, 'deny', '有 leadership 职务不等于有权限');
  assert.ok(d.reasonCodes.includes('AUTH_MANDATE_NOT_FOUND'));
});

test('PG12：委员会归档后相关授权失效', async (t) => {
  const env = await makeSeeded(t, 'committee-pg13-');
  const sub = env.committee.commands.createCommittee(env.rootCtx, {
    name: '子委员会', parentCommitteeId: env.seed.committeeId,
  }).payload.committeeId;
  env.committee.commands.registerPrincipal(env.rootCtx, { principalId: 'p-a', kind: 'agent', displayName: 'A' });
  const membershipId = env.committee.commands.grantMembership(env.rootCtx, {
    principalId: 'p-a', committeeId: sub,
  }).payload.membershipId;
  const nowMs = Date.now();
  env.committee.commands.issueMandate(env.rootCtx, {
    granteePrincipalId: 'p-a',
    committeeId: sub,
    membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  env.committee.commands.archiveCommittee(env.rootCtx, { committeeId: sub });

  const ctx = await env.committee.authenticator.authenticate({ principalId: 'p-a' });
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny');
});

test('PG13：策略评估是确定性纯函数', async (t) => {
  const env = await makeSeeded(t, 'committee-pg14-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  const snap = env.committee.__internal.store.readSnapshot();
  const req = {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  };
  const fixed = 1_800_000_000_000;
  const a = evaluateOrganizationPolicy(snap, req, { now: fixed });
  const b = evaluateOrganizationPolicy(snap, req, { now: fixed });
  assert.equal(a.outcome, b.outcome);
  assert.deepEqual(a.reasonCodes, b.reasonCodes);
  assert.equal(a.requestFingerprint, b.requestFingerprint);
  assert.equal(a.organizationRevision, b.organizationRevision);
});

test('PG14：评估异常不 fail-open', async (t) => {
  const env = await makeSeeded(t, 'committee-pg15-');
  // 构造一个会抛错的快照（mandates 不是数组）
  // 用一个合法 action，但快照里 mandates 不是数组 → 遍历时抛错 → 必须 deny 而非放行
  const broken = { revision: 1, principals: [], committees: [], memberships: [], roleDefinitions: [], roleAssignments: [], mandates: null, delegations: [] };
  const d = evaluateOrganizationPolicy(broken, {
    actorContext: env.rootCtx, action: 'organization.committee.create', resource: null,
  });
  assert.equal(d.outcome, 'deny', '评估异常必须 deny，不能放行');
  // 具体理由可能是更早的检查命中（如 Principal 缺失）；核心是「没有 allow」
  assert.ok(d.reasonCodes.length > 0);
});

test('PG14b：快照结构损坏时遍历异常也被 deny 捕获', async (t) => {
  const env = await makeSeeded(t, 'committee-pg14b-');
  const snap = env.committee.__internal.store.readSnapshot();
  // 保留 principals 让前面的检查通过，只破坏 mandates
  const broken = { ...snap, mandates: null };
  const d = evaluateOrganizationPolicy(broken, {
    actorContext: env.rootCtx, action: 'organization.committee.create', resource: null,
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_POLICY_EVALUATION_FAILED'),
    `应报评估失败，实际 ${JSON.stringify(d.reasonCodes)}`);
});

test('PG15：决策结果含完整字段', async (t) => {
  const env = await makeSeeded(t, 'committee-pg16-');
  const m = await makeMember(t, env, { principalId: 'p-a' });
  issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  const snap = env.committee.__internal.store.readSnapshot();
  const d = evaluateOrganizationPolicy(snap, {
    actorContext: m.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'allow');
  for (const key of ['decisionId', 'outcome', 'reasonCodes', 'subjectPrincipalId', 'action',
    'organizationRevision', 'policyVersion', 'mandateIds', 'evaluatedAt', 'requestFingerprint']) {
    assert.ok(key in d, `决策缺少字段 ${key}`);
  }
  assert.equal(d.subjectPrincipalId, 'p-a');
  assert.equal(d.mandateIds.length, 1);
});

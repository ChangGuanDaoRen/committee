// POC-03 补充安全测试：覆盖任务书测试矩阵中此前没有真实用例的条目。
//
// 这些用例对应「权限绕过 / 伪造身份 / 授权链边界」类风险，
// 不属于 happy path，任何一个失败都意味着门禁可被绕过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSeeded, makeMember, issueToolMandate } from './helpers.mjs';
import { evaluateOrganizationPolicy } from '../../src/authorization/policy-evaluator.mjs';

const WIDE_ACTIONS = [
  'tool.invoke.read', 'tool.invoke.write', 'tool.invoke.process',
  'authorization.delegation.create', 'authorization.delegation.revoke',
];

async function env(t, prefix) {
  const e = await makeSeeded(t, prefix);
  const a = await makeMember(t, e, { principalId: 'p-a' });
  const b = await makeMember(t, e, { principalId: 'p-b' });
  return { ...e, a, b };
}

function childScope(overrides = {}) {
  const nowMs = Date.now();
  return {
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 1800000).toISOString(),
    delegable: false, maxDelegationDepth: 0,
    ...overrides,
  };
}

test('SG1：委派环被拒绝（delegatee 已在源授权链上）', async (t) => {
  const e = await env(t, 'committee-sg1-');
  const parent = issueToolMandate(e.committee, {
    rootCtx: e.rootCtx, seed: e.seed,
    granteePrincipalId: 'p-a', membershipId: e.a.membershipId,
    actions: WIDE_ACTIONS, toolIds: ['demo.read'],
    delegable: true, maxDelegationDepth: 3, expiresInMs: 7200000,
  });
  // a → b
  const d1 = e.committee.commands.createDelegation(e.a.ctx, {
    sourceMandateId: parent.payload.mandateId,
    delegateePrincipalId: 'p-b',
    child: { membershipId: e.b.membershipId, ...childScope({ delegable: true, maxDelegationDepth: 2 }) },
  });
  // b → a：a 已在链上，构成环
  assert.throws(() => e.committee.commands.createDelegation(e.b.ctx, {
    sourceMandateId: d1.childMandate.payload.mandateId,
    delegateePrincipalId: 'p-a',
    child: { membershipId: e.a.membershipId, ...childScope() },
  }), (err) => ['AUTH_DELEGATION_CYCLE', 'AUTH_DELEGATION_SELF', 'AUTH_POLICY_DENIED',
    'AUTH_DELEGATION_NOT_DELEGABLE'].includes(err.code));
});

test('SG2：直接委派给自己被拒绝（不经门禁也要拒）', async (t) => {
  const e = await env(t, 'committee-sg2-');
  const parent = issueToolMandate(e.committee, {
    rootCtx: e.rootCtx, seed: e.seed,
    granteePrincipalId: 'p-a', membershipId: e.a.membershipId,
    actions: WIDE_ACTIONS, toolIds: ['demo.read'],
    delegable: true, maxDelegationDepth: 2, expiresInMs: 7200000,
  });
  assert.throws(() => e.committee.__internal.auth.createDelegation({
    sourceMandateId: parent.payload.mandateId,
    delegatorPrincipalId: 'p-a',
    delegateePrincipalId: 'p-a',
    child: { membershipId: e.a.membershipId, ...childScope() },
    actorRef: 'test',
  }), (err) => err.code === 'AUTH_DELEGATION_SELF');
});

test('SG3：调用者传入的 actorRef 被忽略，事件用上下文派生值', async (t) => {
  const e = await env(t, 'committee-sg3-');
  e.committee.commands.registerPrincipal(e.rootCtx, {
    principalId: 'p-c', kind: 'agent', displayName: 'C',
    actorRef: 'principal:p-a', // 试图伪装成 p-a
  });
  const events = e.committee.__internal.store.readAllEvents();
  const last = events[events.length - 1];
  assert.equal(last.actorRef, `principal:${e.seed.rootPrincipal}`,
    'actorRef 必须来自可信上下文，不能采纳调用者传值');
  assert.notEqual(last.actorRef, 'principal:p-a');
});

test('SG4：普通主体不能签发顶层（无父）Mandate 给自己扩权', async (t) => {
  const e = await env(t, 'committee-sg4-');
  // p-a 无任何授权，试图直接签发一条覆盖 process 的 Mandate
  const nowMs = Date.now();
  assert.throws(() => e.committee.commands.issueMandate(e.a.ctx, {
    granteePrincipalId: 'p-a',
    committeeId: e.seed.committeeId,
    membershipId: e.a.membershipId,
    actions: ['tool.invoke.process'], toolIds: ['demo.process'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  }), (err) => ['AUTH_POLICY_DENIED', 'AUTH_MANDATE_NOT_FOUND', 'AUTH_MANDATE_ACTION_NOT_COVERED']
    .includes(err.code));
});

test('SG5：Mandate 的 issuer 由上下文强制注入，不接受伪造值', async (t) => {
  const e = await env(t, 'committee-sg5-');
  const nowMs = Date.now();
  const ev = e.committee.commands.issueMandate(e.rootCtx, {
    issuerPrincipalId: 'p-a',           // 伪造
    granteePrincipalId: 'p-b',
    committeeId: e.seed.committeeId,
    membershipId: e.b.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  assert.equal(ev.payload.issuerPrincipalId, e.seed.rootPrincipal);
  assert.notEqual(ev.payload.issuerPrincipalId, 'p-a');
});

test('SG6：撤销级联按深度降序提交，事件流中不出现「父先撤、子后撤」', async (t) => {
  const e = await env(t, 'committee-sg6-');
  const parent = issueToolMandate(e.committee, {
    rootCtx: e.rootCtx, seed: e.seed,
    granteePrincipalId: 'p-a', membershipId: e.a.membershipId,
    actions: WIDE_ACTIONS, toolIds: ['demo.read'],
    delegable: true, maxDelegationDepth: 3, expiresInMs: 7200000,
  });
  const d1 = e.committee.commands.createDelegation(e.a.ctx, {
    sourceMandateId: parent.payload.mandateId,
    delegateePrincipalId: 'p-b',
    child: { membershipId: e.b.membershipId, ...childScope({ delegable: true, maxDelegationDepth: 2 }) },
  });

  e.committee.commands.revokeMandate(e.rootCtx, { mandateId: parent.payload.mandateId });

  // 取该批次内的 MandateRevoked 事件，检查顺序：子先于父
  const revoked = e.committee.__internal.store.readAllEvents()
    .filter((ev) => ev.eventType === 'MandateRevoked')
    .map((ev) => ev.payload.mandateId);

  const parentIdx = revoked.indexOf(parent.payload.mandateId);
  const childIdx = revoked.indexOf(d1.childMandate.payload.mandateId);
  assert.ok(parentIdx >= 0 && childIdx >= 0, '父子都应被撤销');
  assert.ok(childIdx < parentIdx,
    `子授权应先于父授权撤销（实际顺序：${JSON.stringify(revoked)}）`);
});

test('SG7：组织命令未授权时不得写入任何事件', async (t) => {
  const e = await env(t, 'committee-sg7-');
  const before = e.committee.__internal.store.readAllEvents().length;
  assert.throws(() => e.committee.commands.registerPrincipal(e.a.ctx, {
    principalId: 'p-should-not-exist', kind: 'agent', displayName: 'X',
  }));
  const after = e.committee.__internal.store.readAllEvents().length;
  assert.equal(after, before, '被拒绝的命令不得留下事件');
});

test('SG8：授权声明数据域后，请求不带 dataDomains 必须拒绝', async (t) => {
  const e = await env(t, 'committee-sg8-');
  const nowMs = Date.now();
  e.committee.commands.issueMandate(e.rootCtx, {
    granteePrincipalId: 'p-a',
    committeeId: e.seed.committeeId,
    membershipId: e.a.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: ['internal'] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  const snap = e.committee.__internal.store.readSnapshot();

  // 不带 dataDomains → 拒绝
  let d = evaluateOrganizationPolicy(snap, {
    actorContext: e.a.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny', '缺 dataDomains 不得放行');

  // 带范围内的 dataDomains → 允许
  d = evaluateOrganizationPolicy(snap, {
    actorContext: e.a.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
  });
  assert.equal(d.outcome, 'allow');

  // 带范围外的 dataDomains → 拒绝
  d = evaluateOrganizationPolicy(snap, {
    actorContext: e.a.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1', dataDomains: ['secret'] },
  });
  assert.equal(d.outcome, 'deny');
});

test('SG9：resourceScope 声明 resourceIds 后，缺 id 不得放行', async (t) => {
  const e = await env(t, 'committee-sg9-');
  const nowMs = Date.now();
  e.committee.commands.issueMandate(e.rootCtx, {
    granteePrincipalId: 'p-a',
    committeeId: e.seed.committeeId,
    membershipId: e.a.membershipId,
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: ['doc-1'], dataDomains: [] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  const snap = e.committee.__internal.store.readSnapshot();
  for (const resource of [null, {}, { type: 'demo' }, { id: 'doc-1' }, { type: 'demo', id: 'doc-2' }]) {
    const d = evaluateOrganizationPolicy(snap, {
      actorContext: e.a.ctx, action: 'tool.invoke.read', toolId: 'demo.read', resource,
    });
    assert.equal(d.outcome, 'deny', `resource=${JSON.stringify(resource)} 不得放行`);
  }
  const ok = evaluateOrganizationPolicy(snap, {
    actorContext: e.a.ctx, action: 'tool.invoke.read', toolId: 'demo.read',
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(ok.outcome, 'allow');
});

test('SG10：未知 action 与系统保护动作都不产生 allow', async (t) => {
  const e = await env(t, 'committee-sg10-');
  const snap = e.committee.__internal.store.readSnapshot();
  const cases = [
    ['organization.nonexistent.action', 'AUTH_UNKNOWN_ACTION'],
    ['system.root.initialize', 'AUTH_SYSTEM_GUARDED_ACTION'],
    ['system.credentials.configure', 'AUTH_SYSTEM_GUARDED_ACTION'],
    ['system.tool-adapter.enable', 'AUTH_SYSTEM_GUARDED_ACTION'],
  ];
  for (const [action, code] of cases) {
    const d = evaluateOrganizationPolicy(snap, { actorContext: e.rootCtx, action, resource: null });
    assert.equal(d.outcome, 'deny', `${action} 必须拒绝`);
    assert.ok(d.reasonCodes.includes(code), `${action} 应报 ${code}，实际 ${d.reasonCodes}`);
  }
});

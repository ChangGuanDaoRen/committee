// Tool Gateway 双门禁与审批测试（POC-03）。
//
// 核心断言：只有「组织 allow + 技术 allow + 审批有效」才真正调用 Adapter；
// 所有拒绝与 pending 情形都必须证明 Adapter 未被调用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSeeded, makeMember, issueToolMandate } from '../authorization/helpers.mjs';

/**
 * 统计 Adapter 真实调用次数。
 * 工具定义是 frozen 的（运行期不可改写），所以通过 mock Adapter 层计数，
 * 而不是篡改已注册的工具对象。
 */
function spyOnAdapter(committee) {
  const calls = [];
  const registry = committee.__internal.registry;
  const originals = new Map();
  for (const toolId of ['demo.read', 'demo.write', 'demo.process']) {
    const tool = registry.get(toolId);
    if (tool) originals.set(toolId, tool.handler);
  }
  // 用 gateway 的 adapter 注入点计数：adapter 返回的函数就是真正被调用的实现
  committee.gateway.__setAdapterForTests?.((toolId) => {
    const original = originals.get(toolId);
    return async (ctx) => { calls.push({ toolId, ctx }); return original(ctx); };
  });
  return calls;
}

async function setupWithAgent(t, prefix, { actions, toolIds, constraints, delegable = false, maxDelegationDepth = 0 } = {}) {
  const env = await makeSeeded(t, prefix);
  const m = await makeMember(t, env, { principalId: 'p-a' });
  const mandate = issueToolMandate(env.committee, {
    rootCtx: env.rootCtx, seed: env.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: actions ?? ['tool.invoke.read', 'tool.invoke.write', 'tool.invoke.process'],
    toolIds: toolIds ?? ['demo.read', 'demo.write', 'demo.process'],
    constraints: constraints ?? { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    delegable, maxDelegationDepth,
  });
  return { ...env, m, mandateId: mandate.payload.mandateId };
}

test('GW1：allow + allow + 无需审批 → 执行一次', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw1-');
  const calls = spyOnAdapter(env.committee);
  const r = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-1', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(r.outcome, 'succeeded');
  assert.equal(r.executed, true);
  assert.equal(calls.length, 1);
});

test('GW2：组织 deny + 技术 allow → 不执行', async (t) => {
  const env = await makeSeeded(t, 'committee-gw2-');
  const m = await makeMember(t, env, { principalId: 'p-a' }); // 无 Mandate
  const calls = spyOnAdapter(env.committee);
  const r = await env.committee.gateway.invoke({
    actorContext: m.ctx, invocationId: 'inv-2', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(r.outcome, 'denied');
  assert.equal(r.stage, 'organization');
  assert.equal(calls.length, 0, 'Adapter 不得被调用');
});

test('GW3：组织 allow + 技术 deny → 不执行', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw3-', {
    actions: ['tool.invoke.read'], toolIds: ['demo.read'],
  });
  const calls = spyOnAdapter(env.committee);
  // 请求一个未授权的工具：组织层会先拦（toolId 不在 Mandate）
  const r = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-3', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(r.outcome, 'denied');
  assert.equal(calls.length, 0);
});

test('GW4：技术层路径穿越 → 不执行', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw4-');
  const calls = spyOnAdapter(env.committee);
  const r = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-4', toolId: 'demo.read',
    args: { resourceId: '../../etc/passwd' }, resource: { type: 'demo', id: '../../etc/passwd' },
  });
  assert.equal(r.outcome, 'denied');
  assert.equal(r.stage, 'technical');
  assert.equal(calls.length, 0);
});

test('GW5：需要审批但未批准 → pending，不执行', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw5-');
  const calls = spyOnAdapter(env.committee);
  const r = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-5', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(r.outcome, 'approval_pending');
  assert.ok(r.approvalId);
  assert.equal(calls.length, 0, '待审批时不得执行');
});

test('GW6：审批后执行一次', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw6-');
  const calls = spyOnAdapter(env.committee);
  const first = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-6', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(first.outcome, 'approval_pending');

  env.committee.approvalProvider.approve(first.approvalId);

  const second = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-6', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
    approvalId: first.approvalId,
  });
  assert.equal(second.outcome, 'succeeded');
  assert.equal(second.executed, true);
  assert.equal(calls.length, 1);
});

test('GW7：参数变化后旧审批失效', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw7-');
  const calls = spyOnAdapter(env.committee);
  const first = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-7', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
  });
  env.committee.approvalProvider.approve(first.approvalId);

  // 改参数，重用旧审批
  const second = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-7', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'CHANGED' }, resource: { type: 'demo', id: 'doc-1' },
    approvalId: first.approvalId,
  });
  assert.notEqual(second.outcome, 'succeeded');
  assert.equal(calls.length, 0, '参数变化后不得执行');
});

test('GW8：审批票据只能消费一次', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw8-');
  const calls = spyOnAdapter(env.committee);
  const first = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-8a', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
  });
  env.committee.approvalProvider.approve(first.approvalId);

  const ok = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-8a', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
    approvalId: first.approvalId,
  });
  assert.equal(ok.outcome, 'succeeded');

  // 用同一票据做第二次调用（不同 invocationId）
  const second = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-8b', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
    approvalId: first.approvalId,
  });
  assert.notEqual(second.outcome, 'succeeded');
  assert.equal(calls.length, 1, '只应执行一次');
});

test('GW9：组织版本变化后待审批票据失效', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw9-');
  const calls = spyOnAdapter(env.committee);
  const first = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-9', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
  });
  env.committee.approvalProvider.approve(first.approvalId);

  // 组织发生写入，revision 变化
  env.committee.commands.registerPrincipal(env.rootCtx, { principalId: 'p-extra', kind: 'agent', displayName: 'E' });

  const second = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-9', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1' },
    approvalId: first.approvalId,
  });
  assert.notEqual(second.outcome, 'succeeded', '组织版本变化后审批应失效');
  assert.equal(calls.length, 0);
});

test('GW10：同 invocationId 同参数返回既有结果，不重复执行', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw10-');
  const calls = spyOnAdapter(env.committee);
  const a = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-10', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  const b = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-10', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(a.outcome, 'succeeded');
  assert.equal(b.outcome, 'succeeded');
  assert.equal(b.replay, true);
  assert.equal(calls.length, 1, '只执行一次');
});

test('GW11：同 invocationId 不同参数 → 拒绝', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw11-');
  const calls = spyOnAdapter(env.committee);
  await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-11', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  const r = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-11', toolId: 'demo.read',
    args: { resourceId: 'doc-2' }, resource: { type: 'demo', id: 'doc-2' },
  });
  assert.equal(r.outcome, 'denied');
  assert.ok(r.reasonCodes.includes('INVOCATION_ID_CONFLICT'));
  assert.equal(calls.length, 1);
});

test('GW12：撤销 Mandate 后再调用被拒绝，不执行', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw12-');
  const calls = spyOnAdapter(env.committee);
  const first = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-12a', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(first.outcome, 'succeeded');

  env.committee.commands.revokeMandate(env.rootCtx, { mandateId: env.mandateId });

  const second = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-12b', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(second.outcome, 'denied');
  assert.equal(second.stage, 'organization');
  assert.equal(calls.length, 1, '撤销后不得再执行');
});

test('GW13：无 ActorContext 被拒绝', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw13-');
  await assert.rejects(() => env.committee.gateway.invoke({
    actorContext: null, invocationId: 'inv-13', toolId: 'demo.read', args: { resourceId: 'doc-1' },
  }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_REQUIRED');
});

test('GW14：审批成功但执行失败，状态不得记为 succeeded', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw14-');
  // 让 Adapter 抛错（工具定义是 frozen 的，不能改 handler）
  env.committee.gateway.__setAdapterForTests(() => async () => { throw new Error('simulated failure'); });

  const first = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-14', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: { type: 'demo', id: 'doc-1' },
  });
  env.committee.approvalProvider.approve(first.approvalId);
  const r = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-14', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: { type: 'demo', id: 'doc-1' },
    approvalId: first.approvalId,
  });
  assert.equal(r.outcome, 'failed');
  assert.equal(r.executed, true);

  const inv = env.committee.queries.getInvocation('inv-14');
  assert.equal(inv.status, 'failed', '失败不得记为 succeeded');
});

test('GW18：执行中断且结果未知记为 outcome_unknown，重放不得重试', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw16-');
  let calls = 0;
  env.committee.gateway.__setAdapterForTests(() => async () => {
    calls += 1;
    throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  });
  const input = {
    actorContext: env.m.ctx, invocationId: 'inv-16', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  };
  const first = await env.committee.gateway.invoke(input);
  assert.equal(first.outcome, 'outcome_unknown');
  assert.equal(first.outcomeUnknown, true);
  assert.equal(first.executed, true);
  const inv = env.committee.queries.getInvocation('inv-16');
  assert.equal(inv.status, 'outcome_unknown');
  env.committee.__internal.rebuildJournalProjection();
  assert.equal(env.committee.queries.getInvocation('inv-16').status, 'outcome_unknown');
  const replay = await env.committee.gateway.invoke(input);
  assert.equal(replay.outcome, 'outcome_unknown');
  assert.equal(replay.outcomeUnknown, true);
  assert.equal(replay.executed, false);
  assert.equal(calls, 1, 'UNKNOWN 不得自动重试副作用');
});

test('GW15：Journal 记录完整且可重建', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw15-');
  await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-15', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  const before = env.committee.queries.getInvocation('inv-15');
  assert.equal(before.status, 'succeeded');
  assert.ok(before.requestFingerprint);
  assert.ok(before.mandateIds.length > 0);

  env.committee.__internal.rebuildJournalProjection();
  const after = env.committee.queries.getInvocation('inv-15');
  assert.deepEqual(after, before);
});

test('GW16：Journal 与 Org Event Store 完全分离', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw16-');
  const orgEventsBefore = env.committee.__internal.store.readAllEvents().length;
  await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-16', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  const orgEventsAfter = env.committee.__internal.store.readAllEvents().length;
  assert.equal(orgEventsAfter, orgEventsBefore, '工具执行不得写入组织事件流');

  const journalEvents = env.committee.__internal.journal.readAllEvents();
  assert.ok(journalEvents.length > 0, '执行必须记入独立 Journal');
  // 两个数据库文件不同
  assert.notEqual(env.committee.__internal.journal.file, env.committee.__internal.store.file);
});

test('GW17：审批被拒后不执行', async (t) => {
  const env = await setupWithAgent(t, 'committee-gw17-');
  const calls = spyOnAdapter(env.committee);
  const first = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-17', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: { type: 'demo', id: 'doc-1' },
  });
  env.committee.approvalProvider.reject(first.approvalId);
  const r = await env.committee.gateway.invoke({
    actorContext: env.m.ctx, invocationId: 'inv-17', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: { type: 'demo', id: 'doc-1' },
    approvalId: first.approvalId,
  });
  assert.notEqual(r.outcome, 'succeeded');
  assert.equal(calls.length, 0);
});

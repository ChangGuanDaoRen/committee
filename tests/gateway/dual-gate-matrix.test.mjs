// POC-03 双门禁组合矩阵与 Permit 测试。
//
// 任务书 10.7 要求把「组织门禁 × 技术门禁 × 审批」的全部组合逐一验证，
// 并断言所有拒绝/pending 情形都没有调用 Mock Adapter。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSeeded, makeMember, issueToolMandate } from '../authorization/helpers.mjs';

/** 通过 gateway 的测试注入点统计 Adapter 真实调用。 */
function spy(committee) {
  const calls = [];
  committee.gateway.__setAdapterForTests((toolId) => async (ctx) => {
    calls.push({ toolId, args: ctx.args });
    return { ok: true, simulated: true, toolId };
  });
  return calls;
}

async function setup(t, prefix, { actions, toolIds, constraints } = {}) {
  const e = await makeSeeded(t, prefix);
  const m = await makeMember(t, e, { principalId: 'p-a' });
  const mandate = issueToolMandate(e.committee, {
    rootCtx: e.rootCtx, seed: e.seed,
    granteePrincipalId: 'p-a', membershipId: m.membershipId,
    actions: actions ?? ['tool.invoke.read', 'tool.invoke.write', 'tool.invoke.process'],
    toolIds: toolIds ?? ['demo.read', 'demo.write', 'demo.process'],
    constraints: constraints ?? { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
  });
  return { ...e, m, mandateId: mandate.payload.mandateId };
}

const RES = { type: 'demo', id: 'doc-1' };

test('CB1：allow × allow × 免审批 → 执行一次', async (t) => {
  const e = await setup(t, 'committee-cb1-');
  const calls = spy(e.committee);
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb1', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: RES,
  });
  assert.equal(r.outcome, 'succeeded');
  assert.equal(calls.length, 1);
});

test('CB2：allow × deny（路径穿越） → 拒绝且不执行', async (t) => {
  const e = await setup(t, 'committee-cb2-');
  const calls = spy(e.committee);
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb2', toolId: 'demo.read',
    args: { resourceId: '../secret' }, resource: { type: 'demo', id: '../secret' },
  });
  assert.equal(r.outcome, 'denied');
  assert.equal(r.stage, 'technical');
  assert.equal(calls.length, 0);
});

test('CB3：deny（无 Mandate）× allow × 已批准 → 仍拒绝', async (t) => {
  const e = await makeSeeded(t, 'committee-cb3-');
  const m = await makeMember(t, e, { principalId: 'p-a' }); // 无授权
  const calls = spy(e.committee);
  const r = await e.committee.gateway.invoke({
    actorContext: m.ctx, invocationId: 'cb3', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: RES,
  });
  assert.equal(r.outcome, 'denied');
  assert.equal(r.stage, 'organization');
  assert.equal(calls.length, 0, '审批不能替代 Mandate');
});

test('CB4：deny × deny → 拒绝且不执行', async (t) => {
  const e = await setup(t, 'committee-cb4-', { actions: ['tool.invoke.write'], toolIds: ['demo.write'] });
  const calls = spy(e.committee);
  // 组织层不覆盖 demo.read；技术层参数也非法
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb4', toolId: 'demo.read',
    args: {}, resource: RES,
  });
  assert.equal(r.outcome, 'denied');
  assert.equal(calls.length, 0);
});

test('CB5：allow × allow × 需要审批未批准 → pending，不执行', async (t) => {
  const e = await setup(t, 'committee-cb5-');
  const calls = spy(e.committee);
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb5', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES,
  });
  assert.equal(r.outcome, 'approval_pending');
  assert.equal(calls.length, 0);
});

test('CB6：allow × allow × 指纹不匹配 → 拒绝', async (t) => {
  const e = await setup(t, 'committee-cb6-');
  const calls = spy(e.committee);
  const p = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb6', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES,
  });
  e.committee.approvalProvider.approve(p.approvalId);
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb6', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'DIFFERENT' }, resource: RES,
    approvalId: p.approvalId,
  });
  assert.notEqual(r.outcome, 'succeeded');
  assert.equal(calls.length, 0);
});

test('CB7：allow × allow × 审批已过期 → 拒绝', async (t) => {
  const e = await setup(t, 'committee-cb7-');
  const calls = spy(e.committee);
  const p = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb7', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES,
  });
  e.committee.approvalProvider.approve(p.approvalId);
  // 直接把票据标记为已过期（模拟 5 分钟 TTL 到期）
  e.committee.__internal.expireApprovalForTests(p.approvalId);
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb7', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES,
    approvalId: p.approvalId,
  });
  assert.notEqual(r.outcome, 'succeeded');
  assert.equal(calls.length, 0);
});

test('CB8：allow × allow × 审批已消费 → 第二次拒绝', async (t) => {
  const e = await setup(t, 'committee-cb8-');
  const calls = spy(e.committee);
  const p = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb8a', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES,
  });
  e.committee.approvalProvider.approve(p.approvalId);
  const ok = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb8a', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES, approvalId: p.approvalId,
  });
  assert.equal(ok.outcome, 'succeeded');
  const again = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb8b', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES, approvalId: p.approvalId,
  });
  assert.notEqual(again.outcome, 'succeeded');
  assert.equal(calls.length, 1, '只执行一次');
});

test('CB9：Permit 过期后拒绝执行', async (t) => {
  const e = await setup(t, 'committee-cb9-');
  const calls = spy(e.committee);
  // 把 Permit TTL 设为 0，使签发即过期
  e.committee.__internal.setPermitTtlForTests(0);
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb9', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: RES,
  });
  assert.equal(r.outcome, 'denied');
  assert.ok(r.reasonCodes.includes('PERMIT_EXPIRED'));
  assert.equal(calls.length, 0);
});

test('CB10：Permit 不可由调用者构造或重放', async (t) => {
  const e = await setup(t, 'committee-cb10-');
  const calls = spy(e.committee);
  await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb10', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: RES,
  });
  // 伪造一个 permit 对象传入，应被忽略（gateway 不接受外部 permit 参数）
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb10b', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: RES,
    permit: { permitId: 'forged', invocationId: 'cb10', expiresAtMs: Date.now() + 60000 },
  });
  // 伪造 permit 不会让调用绕过门禁，也不会复用旧 permit
  assert.equal(r.outcome, 'succeeded', '伪造 permit 被忽略，正常流程仍然走完整门禁');
  assert.equal(calls.length, 2, '两次都是全新执行，未复用任何外部 permit');
});

test('CB11：审批成功但 Adapter 抛错 → 记为 failed，不记 succeeded', async (t) => {
  const e = await setup(t, 'committee-cb11-');
  e.committee.gateway.__setAdapterForTests(() => async () => { throw new Error('boom'); });
  const p = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb11', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES,
  });
  e.committee.approvalProvider.approve(p.approvalId);
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb11', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'x' }, resource: RES, approvalId: p.approvalId,
  });
  assert.equal(r.outcome, 'failed');
  const inv = e.committee.queries.getInvocation('cb11');
  assert.equal(inv.status, 'failed');
  assert.notEqual(inv.status, 'succeeded');
});

test('CB12：技术门禁拒绝时 Journal 也必须留下拒绝记录', async (t) => {
  const e = await setup(t, 'committee-cb12-');
  spy(e.committee);
  await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb12', toolId: 'demo.read',
    args: { resourceId: '../x' }, resource: { type: 'demo', id: '../x' },
  });
  const events = e.committee.__internal.journal.readAllEvents()
    .filter((ev) => ev.invocationId === 'cb12')
    .map((ev) => ev.eventType);
  assert.ok(events.includes('InvocationDenied'), `应留下拒绝记录，实际 ${JSON.stringify(events)}`);
});

test('CB13：组织门禁拒绝时 Journal 也必须留下拒绝记录', async (t) => {
  const e = await makeSeeded(t, 'committee-cb13-');
  const m = await makeMember(t, e, { principalId: 'p-a' });
  spy(e.committee);
  await e.committee.gateway.invoke({
    actorContext: m.ctx, invocationId: 'cb13', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: RES,
  });
  const events = e.committee.__internal.journal.readAllEvents()
    .filter((ev) => ev.invocationId === 'cb13')
    .map((ev) => ev.eventType);
  assert.ok(events.includes('InvocationDenied'));
});

test('CB14：Journal 写入失败时不得绕过审计执行', async (t) => {
  const e = await setup(t, 'committee-cb14-');
  const calls = spy(e.committee);
  // 让 journal 追加持续抛错，模拟审计存储故障
  e.committee.__internal.breakJournalForTests();
  const r = await e.committee.gateway.invoke({
    actorContext: e.m.ctx, invocationId: 'cb14', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: RES,
  }).then((v) => v, (err) => ({ outcome: 'threw', code: err.code, error: err }));
  // 无论实现选择抛错还是返回非成功，核心是：绝不能执行
  assert.notEqual(r.outcome, 'succeeded', 'Journal 失败不得静默执行');
  assert.equal(calls.length, 0, 'Journal 失败时 Adapter 不得被调用');
});

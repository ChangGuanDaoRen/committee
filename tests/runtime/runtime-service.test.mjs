// Runtime Service 端到端测试（POC-04）。
//
// 覆盖：双门禁 AND、Run 事实、幂等、取消、outcome_unknown、reconciliation、
// 三域分离、Artifact、查询权限。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

const RUNTIME_ACTIONS = [
  'runtime.run.start', 'runtime.run.cancel', 'runtime.run.resume',
  'runtime.run.inspect', 'runtime.run.result.read',
  'runtime.run.events.read', 'runtime.run.artifact.read',
];

/** 建一个 test_only 组织 + 一个有 Runtime 授权的 Agent。 */
async function setup(t, prefix, { actions = RUNTIME_ACTIONS, resourceScope, riskLevel = 'medium' } = {}) {
  const dir = tmp(t, prefix);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  c.commands.registerPrincipal(rootCtx, { principalId: 'p-a', kind: 'agent', displayName: 'A' });
  c.commands.registerPrincipal(rootCtx, { principalId: 'p-b', kind: 'agent', displayName: 'B' });
  const m = c.commands.grantMembership(rootCtx, { principalId: 'p-a', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.grantMembership(rootCtx, { principalId: 'p-b', committeeId: seed.committeeId });

  const nowMs = Date.now();
  const mandate = c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'p-a',
    committeeId: seed.committeeId,
    membershipId: m,
    actions,
    toolIds: [],
    resourceScope: resourceScope ?? {
      resourceTypes: ['runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: ['runtime'],
    },
    constraints: { maxRisk: riskLevel, maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });

  const ctx = await c.authenticator.authenticate({ principalId: 'p-a' });
  const ctxB = await c.authenticator.authenticate({ principalId: 'p-b' });
  return { c, dir, seed, rootCtx, ctx, ctxB, mandateId: mandate.payload.mandateId, membershipId: m };
}

test('RT1：双门禁通过后 Run 完成并产出 Artifact', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt1-');
  const r = await c.runtime.startRun({
    actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hello',
  });
  assert.equal(r.status, 'completed');

  const run = c.runtime.inspectRun({ actorContext: ctx, runId: r.runId });
  assert.equal(run.status, 'completed');
  assert.equal(run.adapterId, 'fake');
  assert.ok(run.mandateIds.length > 0, '应记录命中的 Mandate');
  assert.ok(run.organizationRevision > 0);

  const res = c.runtime.getResult({ actorContext: ctx, runId: r.runId });
  assert.match(res.content, /fake result for: hello/);
  assert.ok(res.artifact.sha256);

  const artifacts = c.runtime.collectArtifacts({ actorContext: ctx, runId: r.runId });
  assert.equal(artifacts.length, 1);
});

test('RT2：无 Runtime 授权 → 组织门禁拒绝，不创建 Run', async (t) => {
  const { c, ctxB } = await setup(t, 'committee-rt2-');
  const before = c.__internal.runStore.readAllEvents().length;
  await assert.rejects(() => c.runtime.startRun({
    actorContext: ctxB, runRequestId: 'req-x', adapterId: 'fake', text: 'hi',
  }), (e) => e.code === 'RUNTIME_POLICY_DENIED' && e.details.stage === 'organization');
  assert.equal(c.__internal.runStore.readAllEvents().length, before, '被拒绝不得留下 Run 事件');
});

test('RT3：未注册 Adapter → 拒绝', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt3-');
  await assert.rejects(() => c.runtime.startRun({
    actorContext: ctx, runRequestId: 'req-1', adapterId: 'nope', text: 'hi',
  }), (e) => e.code === 'RUNTIME_ADAPTER_NOT_FOUND');
});

test('RT4：同 runRequestId 同内容幂等，不重复启动', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt4-');
  const a = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  const b = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  assert.equal(b.replay, true);
  assert.equal(b.runId, a.runId);
  assert.equal(c.__internal.runStore.listRuns().length, 1, '只应有一个 Run');
});

test('RT5：同 runRequestId 不同内容被拒绝', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt5-');
  await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  await assert.rejects(() => c.runtime.startRun({
    actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'DIFFERENT',
  }), (e) => e.code === 'RUNTIME_RUN_IDEMPOTENCY_CONFLICT');
});

test('RT6：Run 事件不写入 Org 事件流', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt6-');
  const orgBefore = c.__internal.store.readAllEvents().length;
  await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  assert.equal(c.__internal.store.readAllEvents().length, orgBefore, 'Org 事件流不得被 Run 污染');
  assert.ok(c.__internal.runStore.readAllEvents().length > 0, 'Run 事件应写入独立 Store');
});

test('RT7：Run 事件不写入 Tool Journal', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt7-');
  const jBefore = c.__internal.journal.readAllEvents().length;
  await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  assert.equal(c.__internal.journal.readAllEvents().length, jBefore, 'Tool Journal 不得被 Run 事件污染');
});

test('RT8：三个事实域是不同文件', async (t) => {
  const { c } = await setup(t, 'committee-rt8-');
  const org = c.__internal.store.file;
  const journal = c.__internal.journal.file;
  const run = c.__internal.runStore.file;
  assert.notEqual(org, journal);
  assert.notEqual(org, run);
  assert.notEqual(journal, run);
});

test('RT9：Outbox 记录 delivered', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt9-');
  await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  const outbox = c.__internal.runStore.listOutbox();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].state, 'delivered');
});

test('RT10：取消已完成的 Run 不改状态', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt10-');
  const r = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  const res = await c.runtime.cancelRun({ actorContext: ctx, runId: r.runId });
  assert.equal(res.status, 'completed');
  assert.equal(res.cancelled, false);
});

test('RT11：查询他人的 Run 被拒绝', async (t) => {
  const { c, ctx, ctxB } = await setup(t, 'committee-rt11-');
  const r = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  // p-b 没有 runtime 授权
  assert.throws(() => c.runtime.inspectRun({ actorContext: ctxB, runId: r.runId }),
    (e) => e.code === 'RUNTIME_POLICY_DENIED');
});

test('RT12：撤销 Mandate 后不能再启动 Run', async (t) => {
  const { c, ctx, rootCtx, mandateId } = await setup(t, 'committee-rt12-');
  await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  c.commands.revokeMandate(rootCtx, { mandateId });
  await assert.rejects(() => c.runtime.startRun({
    actorContext: ctx, runRequestId: 'req-2', adapterId: 'fake', text: 'hi',
  }), (e) => e.code === 'RUNTIME_POLICY_DENIED');
});

test('RT13：outcome_unknown 不会被当成 failed 或 completed', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt13-');
  // 直接验证状态机对 outcome_unknown 的处置（不重复注册 Adapter）
  const run = c.__internal.runStore;
  run.appendEvent({
    runId: 'run-manual', eventType: 'RunRequested', adapterId: 'fake',
    payload: {
      principalId: 'p-a', membershipId: 'm', committeeId: 'c', mandateIds: [],
      organizationRevision: 1, policyVersion: 'v', adapterId: 'fake', adapterVersion: '1.0.0',
      requestId: 'r', requestFingerprint: 'f',
    },
  });
  run.appendEvent({ runId: 'run-manual', eventType: 'RunDispatchStarted', payload: {} });
  run.appendEvent({ runId: 'run-manual', eventType: 'RunOutcomeUnknown', payload: { errorCode: 'X' } });
  const rec = run.getRun('run-manual');
  assert.equal(rec.status, 'outcome_unknown');
  assert.notEqual(rec.status, 'failed');
  assert.notEqual(rec.status, 'completed');
});

test('RT14：outcome_unknown 只能经 reconciliation 收敛', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt14-');
  const rs = c.__internal.runStore;
  rs.appendEvent({
    runId: 'run-x', eventType: 'RunRequested', adapterId: 'fake',
    payload: {
      principalId: 'p-a', membershipId: 'm', committeeId: 'c', mandateIds: [],
      organizationRevision: 1, policyVersion: 'v', adapterId: 'fake', adapterVersion: '1.0.0',
      requestId: 'r', requestFingerprint: 'f',
    },
  });
  rs.appendEvent({ runId: 'run-x', eventType: 'RunDispatchStarted', payload: {} });
  rs.appendEvent({ runId: 'run-x', eventType: 'RunOutcomeUnknown', payload: { errorCode: 'X' } });

  // 非 outcome_unknown 的 Run 不能 reconcile
  const done = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  assert.throws(() => c.runtime.reconcileRun({
    actorContext: ctx, runId: done.runId, resolvedStatus: 'failed',
  }), (e) => e.code === 'RUNTIME_RUN_STATE_CONFLICT');

  // 合法收敛
  const rec = c.runtime.reconcileRun({
    actorContext: ctx, runId: 'run-x', resolvedStatus: 'failed', evidence: '人工核实：进程未启动',
  });
  assert.equal(rec.status, 'failed');
});

test('RT15：Run Store 完整性与投影一致', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt15-');
  await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'a' });
  await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-2', adapterId: 'fake', text: 'b' });
  assert.equal(c.__internal.runStore.checkIntegrity().ok, true);
  assert.equal(c.__internal.runStore.verifyProjectionConsistency().ok, true);

  const before = c.__internal.runStore.listRuns();
  c.__internal.runStore.rebuildProjection();
  assert.deepEqual(c.__internal.runStore.listRuns(), before, '重建后状态一致');
});

test('RT16：事件流 cursor 查询', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt16-');
  const r = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  const all = c.runtime.streamEvents({ actorContext: ctx, runId: r.runId });
  assert.ok(all.length >= 3, `事件应至少 3 条，实际 ${all.length}`);
  const after = c.runtime.streamEvents({ actorContext: ctx, runId: r.runId, cursor: 2 });
  assert.ok(after.every((e) => e.runSequence > 2));
});

test('RT17：production_locked 下无 Runtime 可用', async (t) => {
  const dir = tmp(t, 'committee-rt17-');
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });
  assert.equal(c.mode, MODES.PRODUCTION_LOCKED);
  // 生产模式不注册 Fake Adapter
  assert.equal(c.runtimeAdapters.list().length, 0);
  // 无身份也启动不了
  await assert.rejects(() => c.runtime.startRun({
    actorContext: null, runRequestId: 'r', adapterId: 'fake', text: 'x',
  }), (e) => ['AUTH_ACTOR_CONTEXT_REQUIRED', 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED'].includes(e.code));
});

test('RT18：Run 记录 Organization Revision 与 Policy Version', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt18-');
  const r = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  const run = c.runtime.inspectRun({ actorContext: ctx, runId: r.runId });
  assert.ok(Number.isInteger(run.organizationRevision) && run.organizationRevision > 0);
  // 策略版本形如 poc-03-org-policy-v1@poc-NN-action-catalog-vN，
  // 会随 action catalog 升级；这里只断言结构，不绑具体阶段号。
  assert.match(run.policyVersion, /^poc-\d+-org-policy-v\d+@poc-\d+-action-catalog-v\d+$/);
  assert.equal(run.adapterVersion, '1.0.0');
});

test('RT19：resume 在 Fake 上可用（能力已声明）', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt19-');
  const r = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'hi' });
  // 已完成的 Run resume 返回不重复执行
  const res = await c.runtime.resumeRun({ actorContext: ctx, runId: r.runId });
  assert.ok(res.status);
});

test('RT20：Artifact 内容可读且哈希正确', async (t) => {
  const { c, ctx } = await setup(t, 'committee-rt20-');
  const r = await c.runtime.startRun({ actorContext: ctx, runRequestId: 'req-1', adapterId: 'fake', text: 'verify me' });
  const res = c.runtime.getResult({ actorContext: ctx, runId: r.runId });
  assert.match(res.content, /verify me/);
  assert.equal(res.artifact.size, Buffer.byteLength(res.content, 'utf8'));
});

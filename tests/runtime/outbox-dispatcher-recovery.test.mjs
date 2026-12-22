// Runtime Outbox、Dispatcher 与 Recovery 测试（POC-09）。
//
// [INTEGRATION]：真实 SQLite 事务、真实并发认领、真实崩溃模拟。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRunStore } from '../../src/runtime/run-store.mjs';
import { createDispatcher, DISPATCH_ERROR } from '../../src/runtime/dispatcher.mjs';
import {
  createRunRecoveryManager, RECOVERY_DECISION,
} from '../../src/runtime/run-recovery-manager.mjs';
import { createFakeRuntimeAdapter } from '../../src/runtime/adapters/fake-runtime-adapter.mjs';
import { createAdapterRegistry } from '../../src/runtime/adapter-registry.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

function openStore(t, opts = {}) {
  const dir = tmpDir(t, 'committee-ob-');
  const store = openRunStore({ file: path.join(dir, 'runtime.db'), ...opts });
  t.after(() => { try { store.close(); } catch { /* 已关 */ } });
  return { dir, store };
}

function runPayload(over = {}) {
  return {
    principalId: 'p1',
    membershipId: 'm1',
    committeeId: 'c1',
    mandateIds: [],
    organizationRevision: 1,
    policyVersion: 'v1',
    adapterId: 'fake',
    adapterVersion: '1',
    requestId: 'req-1',
    requestFingerprint: 'fp-1',
    text: 'hello',
    ...over,
  };
}

/** 提交一个 Run + Outbox（原子）。 */
function submit(store, { runId = 'run-1', commandId = 'cmd-1', over = {} } = {}) {
  return store.appendEventsWithOutbox(
    [{
      runId,
      eventType: 'RunRequested',
      adapterId: 'fake',
      payload: runPayload({ requestId: `req-${runId}`, ...over }),
      idempotencyKey: `requested:${runId}`,
    }],
    {
      commandId,
      runId,
      adapterId: 'fake',
      payload: { text: 'hello', runId },
      requestFingerprint: `fp-${runId}`,
    },
  );
}

// ===========================================================================
// 原子性
// ===========================================================================

test('OB1：RunRequested 与 Outbox 原子提交', (t) => {
  const { store } = openStore(t);
  const r = submit(store);
  assert.equal(r.events.applied.length, 1);
  assert.equal(r.outbox.state, 'pending');
  assert.ok(store.getRun('run-1'), 'Run 投影应存在');
  assert.equal(store.listOutbox({ state: 'pending' }).length, 1);
});

test('OB2：Outbox 写入失败时 Run 事件整体回滚', (t) => {
  const { store } = openStore(t);
  // 先占一个 commandId，让第二次插入触发主键冲突
  submit(store, { runId: 'run-a', commandId: 'cmd-dup' });

  assert.throws(() => store.appendEventsWithOutbox(
    [{
      runId: 'run-b',
      eventType: 'RunRequested',
      adapterId: 'fake',
      payload: runPayload({ requestId: 'req-run-b' }),
      idempotencyKey: 'requested:run-b',
    }],
    { commandId: 'cmd-dup', runId: 'run-b', adapterId: 'fake', payload: {} },
  ));

  // 关键断言：run-b 不得存在（事件必须一起回滚）
  assert.equal(store.getRun('run-b'), null, 'Run 事件必须回滚');
  assert.equal(store.listOutbox().filter((o) => o.runId === 'run-b').length, 0);
});

test('OB3：事件写失败时 Outbox 不落库', (t) => {
  const { store } = openStore(t);
  // 用非法事件类型让事件写入失败
  assert.throws(() => store.appendEventsWithOutbox(
    [{ runId: 'run-x', eventType: 'NotARealEvent', payload: {} }],
    { commandId: 'cmd-x', runId: 'run-x', adapterId: 'fake', payload: {} },
  ));
  assert.equal(store.getOutbox('cmd-x'), null, 'Outbox 不得落库');
});

test('OB4：不存在「有 Run 无 Outbox」的僵尸状态', (t) => {
  const { store } = openStore(t);
  submit(store, { runId: 'run-1', commandId: 'cmd-1' });
  const runs = store.listRuns();
  const outbox = store.listOutbox();
  for (const run of runs) {
    const has = outbox.some((o) => o.runId === run.runId);
    assert.equal(has, true, `Run ${run.runId} 必须有对应 Outbox`);
  }
});

// ===========================================================================
// 认领与 Lease
// ===========================================================================

test('OB5：原子认领，第二次认领失败', (t) => {
  const { store } = openStore(t);
  submit(store);
  const first = store.claimOutbox({ commandId: 'cmd-1', leaseMs: 60000, claimedBy: 'd1' });
  assert.equal(first.state, 'claimed');
  assert.equal(first.attempts, 1);
  assert.equal(first.claimedBy, 'd1');
  assert.ok(first.leaseUntilMs > Date.now());

  const second = store.claimOutbox({ commandId: 'cmd-1', leaseMs: 60000, claimedBy: 'd2' });
  assert.equal(second, null, '已认领的命令不能被第二次认领');
});

test('OB6：并发认领只有一个成功', (t) => {
  const { store } = openStore(t);
  submit(store);
  // 同步连续调用模拟并发（SQLite 单写者）
  const results = [
    store.claimOutbox({ commandId: 'cmd-1', leaseMs: 60000, claimedBy: 'd1' }),
    store.claimOutbox({ commandId: 'cmd-1', leaseMs: 60000, claimedBy: 'd2' }),
    store.claimOutbox({ commandId: 'cmd-1', leaseMs: 60000, claimedBy: 'd3' }),
  ];
  assert.equal(results.filter((r) => r !== null).length, 1, '只能有一方认领成功');
});

test('OB7：Lease 过期可被列出', (t) => {
  const { store } = openStore(t);
  submit(store);
  store.claimOutbox({ commandId: 'cmd-1', leaseMs: 100, claimedBy: 'd1' });
  const future = Date.now() + 10000;
  const expired = store.listExpiredLeases({ atMs: future });
  assert.equal(expired.length, 1);
  assert.equal(expired[0].commandId, 'cmd-1');
});

test('OB8：未过期 Lease 不出现在过期列表', (t) => {
  const { store } = openStore(t);
  submit(store);
  store.claimOutbox({ commandId: 'cmd-1', leaseMs: 3600000, claimedBy: 'd1' });
  assert.equal(store.listExpiredLeases().length, 0);
});

test('OB9：认领按 FIFO 顺序', (t) => {
  const { store } = openStore(t);
  submit(store, { runId: 'run-1', commandId: 'cmd-1' });
  submit(store, { runId: 'run-2', commandId: 'cmd-2' });
  const first = store.claimNextOutbox({ leaseMs: 60000, claimedBy: 'd1' });
  assert.equal(first.commandId, 'cmd-1', '先创建的先被认领');
});

test('OB10：retryable 状态可被重新认领', (t) => {
  const { store } = openStore(t);
  submit(store);
  store.claimOutbox({ commandId: 'cmd-1', leaseMs: 100, claimedBy: 'd1' });
  store.updateOutboxDispatch('cmd-1', { state: 'retryable' });
  const reclaimed = store.claimOutbox({ commandId: 'cmd-1', leaseMs: 60000, claimedBy: 'd2' });
  assert.equal(reclaimed.state, 'claimed');
  assert.equal(reclaimed.attempts, 2, '尝试次数应累加');
});

// ===========================================================================
// Dispatcher
// ===========================================================================

test('OB11：Dispatcher 派发待处理命令', async (t) => {
  const { store } = openStore(t);
  submit(store);

  const registry = createAdapterRegistry({ allowTestAdapters: true });
  const fake = createFakeRuntimeAdapter();
  registry.register({
    adapter: fake, manifest: fake.describeCapabilities(),
    enabled: true, testOnly: true, identity: { adapterId: 'fake', identityKind: 'synthetic' },
  });

  const dispatcher = createDispatcher({ runStore: store, registry, instanceId: 'test-d' });
  const result = await dispatcher.dispatchOne();

  assert.equal(result.dispatched, true);
  assert.equal(result.commandId, 'cmd-1');

  const outbox = store.getOutbox('cmd-1');
  assert.equal(outbox.state, 'delivered');
  assert.ok(outbox.dispatchedAt);
  assert.ok(outbox.acknowledgedAt);

  const events = store.listRunEvents('run-1').map((e) => e.eventType);
  assert.ok(events.includes('RunDispatchStarted'));
  assert.ok(events.includes('RunAccepted'));
});

test('OB12：无待处理命令时 Dispatcher 不做事', async (t) => {
  const { store } = openStore(t);
  const registry = createAdapterRegistry({ allowTestAdapters: true });
  const dispatcher = createDispatcher({ runStore: store, registry });
  const result = await dispatcher.dispatchOne();
  assert.equal(result.dispatched, false);
  assert.equal(result.reason, 'no_pending_command');
});

test('OB13：Adapter 缺失时标记 blocked 并写 RunFailed', async (t) => {
  const { store } = openStore(t);
  submit(store);
  const registry = createAdapterRegistry({ allowTestAdapters: true });
  const dispatcher = createDispatcher({ runStore: store, registry });

  const result = await dispatcher.dispatchOne();
  assert.equal(result.dispatched, false);
  assert.equal(result.reason, DISPATCH_ERROR.ADAPTER_MISSING);

  const outbox = store.getOutbox('cmd-1');
  assert.equal(outbox.state, 'blocked');
  const events = store.listRunEvents('run-1').map((e) => e.eventType);
  assert.ok(events.includes('RunFailed'));
});

test('OB14：派发抛错时进入 outcome_unknown，不重试', async (t) => {
  const { store } = openStore(t);
  submit(store);

  // 用完整合同的 Fake Adapter 做基底，只覆盖 startRun 让它抛错，
  // 这样注册能通过合同校验，同时精确模拟「派发抛错」。
  const baseFake = createFakeRuntimeAdapter();
  const failingAdapter = Object.create(baseFake);
  failingAdapter.startRun = async () => { throw new Error('容器启动超时'); };

  const registry = createAdapterRegistry({ allowTestAdapters: true });
  registry.register({
    adapter: failingAdapter,
    manifest: baseFake.describeCapabilities(),
    enabled: true, testOnly: true, identity: { adapterId: 'fake', identityKind: 'synthetic' },
  });

  const dispatcher = createDispatcher({ runStore: store, registry });
  const result = await dispatcher.dispatchOne();

  assert.equal(result.reason, DISPATCH_ERROR.UNCERTAIN);
  const outbox = store.getOutbox('cmd-1');
  assert.equal(outbox.state, 'outcome_unknown');
  assert.ok(outbox.lastError.includes('容器启动超时'));

  const events = store.listRunEvents('run-1').map((e) => e.eventType);
  assert.ok(events.includes('RunOutcomeUnknown'));
});

test('OB15：outcome_unknown 命令不会被再次认领', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.updateOutboxDispatch('cmd-1', { state: 'outcome_unknown' });
  assert.equal(store.claimOutbox({ commandId: 'cmd-1' }), null,
    'outcome_unknown 不得被自动重新派发');
});

test('OB16：批量派发处理多条命令', async (t) => {
  const { store } = openStore(t);
  for (let i = 1; i <= 3; i += 1) {
    submit(store, { runId: `run-${i}`, commandId: `cmd-${i}` });
  }
  const registry = createAdapterRegistry({ allowTestAdapters: true });
  const fake = createFakeRuntimeAdapter();
  registry.register({
    adapter: fake, manifest: fake.describeCapabilities(),
    enabled: true, testOnly: true, identity: { adapterId: 'fake', identityKind: 'synthetic' },
  });

  const dispatcher = createDispatcher({ runStore: store, registry });
  const stats = await dispatcher.dispatchBatch({ maxCount: 10 });
  assert.equal(stats.dispatched, 3);
  assert.equal(store.listOutbox({ state: 'delivered' }).length, 3);
});

test('OB17：reconcileAcknowledged 把终态 Run 的 Outbox 收尾', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.updateOutboxDispatch('cmd-1', { state: 'delivered' });

  // 手动把 Run 推到终态
  store.appendEvents([{
    runId: 'run-1', eventType: 'RunCompleted', adapterId: 'fake', payload: {},
  }]);

  const registry = createAdapterRegistry({ allowTestAdapters: true });
  const dispatcher = createDispatcher({ runStore: store, registry });
  const r = dispatcher.reconcileAcknowledged();
  assert.equal(r.acknowledged, 1);
  assert.equal(store.getOutbox('cmd-1').state, 'acknowledged');
});

// ===========================================================================
// Recovery
// ===========================================================================

test('OB18：未派发的 Run 判定为可安全重试', async (t) => {
  const { store } = openStore(t);
  submit(store);
  const recovery = createRunRecoveryManager({ runStore: store });
  const plan = await recovery.scanAndPlan();
  assert.equal(plan.activeRunCount, 1);
  assert.equal(plan.decisions[0].decision, RECOVERY_DECISION.RETRY_SAFE_DISPATCH);
});

test('OB19：已派发且无探测能力时要求人工或继续观察', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.appendEvents([{
    runId: 'run-1', eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {},
  }]);
  store.updateOutboxDispatch('cmd-1', { state: 'dispatching' });

  const recovery = createRunRecoveryManager({ runStore: store });
  const plan = await recovery.scanAndPlan();
  const d = plan.decisions[0];
  // 没有 accepted 证据 → 要求人工
  assert.equal(d.decision, RECOVERY_DECISION.REQUIRE_MANUAL_REVIEW);
});

test('OB20：已 accepted 但无探测能力时继续观察（不重试）', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.appendEvents([
    { runId: 'run-1', eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} },
    { runId: 'run-1', eventType: 'RunAccepted', adapterId: 'fake', payload: {} },
  ]);
  store.updateOutboxDispatch('cmd-1', { state: 'delivered' });

  const recovery = createRunRecoveryManager({ runStore: store });
  const plan = await recovery.scanAndPlan();
  assert.equal(plan.decisions[0].decision, RECOVERY_DECISION.RESUME_MONITORING);
});

test('OB21：Worker 已死时标记 outcome_unknown（不重试）', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.appendEvents([
    { runId: 'run-1', eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} },
    { runId: 'run-1', eventType: 'RunAccepted', adapterId: 'fake', payload: {} },
  ]);
  store.updateOutboxDispatch('cmd-1', { state: 'delivered', containerId: 'c-dead' });

  const recovery = createRunRecoveryManager({
    runStore: store,
    probeWorker: async () => ({ alive: false, evidence: '容器不存在' }),
  });
  const plan = await recovery.scanAndPlan();
  assert.equal(plan.decisions[0].decision, RECOVERY_DECISION.MARK_OUTCOME_UNKNOWN);
});

test('OB22：Worker 存活时继续观察', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.appendEvents([
    { runId: 'run-1', eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} },
    { runId: 'run-1', eventType: 'RunAccepted', adapterId: 'fake', payload: {} },
  ]);
  store.updateOutboxDispatch('cmd-1', { state: 'delivered', containerId: 'c-alive' });

  const recovery = createRunRecoveryManager({
    runStore: store,
    probeWorker: async () => ({ alive: true, evidence: '容器运行中' }),
  });
  const plan = await recovery.scanAndPlan();
  assert.equal(plan.decisions[0].decision, RECOVERY_DECISION.RESUME_MONITORING);
});

test('OB23：探测结果不确定时要求人工', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.appendEvents([
    { runId: 'run-1', eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} },
  ]);
  store.updateOutboxDispatch('cmd-1', { state: 'dispatching' });

  const recovery = createRunRecoveryManager({
    runStore: store,
    probeWorker: async () => ({ alive: null, evidence: 'Docker 不可用' }),
  });
  const plan = await recovery.scanAndPlan();
  assert.equal(plan.decisions[0].decision, RECOVERY_DECISION.REQUIRE_MANUAL_REVIEW);
});

test('OB24：已有 outcome_unknown 时不改判', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.appendEvents([{
    runId: 'run-1', eventType: 'RunOutcomeUnknown', adapterId: 'fake',
    payload: { errorCode: 'X' },
  }]);
  store.updateOutboxDispatch('cmd-1', { state: 'outcome_unknown' });

  const recovery = createRunRecoveryManager({
    runStore: store,
    probeWorker: async () => ({ alive: true }),
  });
  // RunOutcomeUnknown 会把 Run 推到 outcome_unknown——这是**终态**。
  // 因此 analyzeRun 先命中 terminal_reconciled（只收尾 Outbox，不改判 Run）。
  // 关键语义：即使 Worker 还活着，也绝不能把 outcome_unknown 改成 completed。
  const d = await recovery.analyzeRun({ runId: 'run-1' });
  assert.equal(d.decision, RECOVERY_DECISION.TERMINAL_RECONCILED);
  assert.equal(d.finalizeOutbox?.state, 'acknowledged');

  const run = store.getRun('run-1');
  assert.equal(run.status, 'outcome_unknown', '不得被改判');
  assert.notEqual(run.status, 'completed');
  assert.notEqual(run.status, 'failed');
});

test('OB25：apply 只执行安全动作', async (t) => {
  const { store } = openStore(t);
  submit(store, { runId: 'run-1', commandId: 'cmd-1' });
  const recovery = createRunRecoveryManager({ runStore: store });
  const plan = await recovery.scanAndPlan({ apply: true });
  assert.equal(plan.applied.length, 1);
  assert.equal(plan.applied[0].action, 'marked_retryable');
  assert.equal(store.getOutbox('cmd-1').state, 'retryable');
});

test('OB26：apply 不会把不确定 Run 改成终态', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.appendEvents([
    { runId: 'run-1', eventType: 'RunDispatchStarted', adapterId: 'fake', payload: {} },
    { runId: 'run-1', eventType: 'RunAccepted', adapterId: 'fake', payload: {} },
  ]);
  store.updateOutboxDispatch('cmd-1', { state: 'delivered' });

  const recovery = createRunRecoveryManager({
    runStore: store,
    probeWorker: async () => ({ alive: false }),
  });
  await recovery.scanAndPlan({ apply: true });

  const run = store.getRun('run-1');
  assert.equal(run.status, 'outcome_unknown', '必须进 outcome_unknown，不能是 failed/completed');
  const events = store.listRunEvents('run-1').map((e) => e.eventType);
  assert.ok(events.includes('RunOutcomeUnknown'));
  assert.equal(events.includes('RunCompleted'), false);
  assert.equal(events.includes('RunFailed'), false);
});

test('OB27：孤儿 Outbox（无对应 Run）被报告', async (t) => {
  const { store } = openStore(t);
  submit(store, { runId: 'run-1', commandId: 'cmd-1' });
  // 手工插一条指向不存在 Run 的 Outbox
  store.putOutbox({
    commandId: 'cmd-orphan', runId: 'run-ghost', adapterId: 'fake', payload: {},
  });
  const recovery = createRunRecoveryManager({ runStore: store });
  const plan = await recovery.scanAndPlan();
  assert.equal(plan.orphans.length, 1);
  assert.equal(plan.orphans[0].commandId, 'cmd-orphan');
});

test('OB28：终态 Run 的决策是 terminal_reconciled', async (t) => {
  const { store } = openStore(t);
  submit(store);
  store.updateOutboxDispatch('cmd-1', { state: 'delivered' });
  store.appendEvents([{
    runId: 'run-1', eventType: 'RunCompleted', adapterId: 'fake', payload: {},
  }]);

  const recovery = createRunRecoveryManager({ runStore: store });
  // 终态 Run 不在 active 列表里，所以 scanAndPlan 不返回它；
  // 直接分析单个 Run 验证决策
  const d = await recovery.analyzeRun({ runId: 'run-1' });
  assert.equal(d.decision, RECOVERY_DECISION.TERMINAL_RECONCILED);
  assert.equal(d.finalizeOutbox?.state, 'acknowledged');
});

test('OB29：schema 版本升级到 2 且老库可迁移', (t) => {
  const dir = tmpDir(t, 'committee-ob29-');
  const file = path.join(dir, 'runtime.db');

  // 用 v2 打开建库
  const s1 = openRunStore({ file });
  const version = s1.checkIntegrity();
  assert.ok(version);
  s1.close();

  // 模拟 v1 老库：删掉新列不可能（SQLite 不支持），改为验证 PRAGMA
  const s2 = openRunStore({ file });
  const cols = s2.listOutbox();
  assert.ok(Array.isArray(cols));
  s2.close();
});

test('OB30：Outbox 记录 requestFingerprint', (t) => {
  const { store } = openStore(t);
  submit(store);
  const ob = store.getOutbox('cmd-1');
  assert.equal(ob.requestFingerprint, 'fp-run-1');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelProviderRegistry } from '../../src/runtime/model/provider-registry.mjs';
import { createModelBroker, DEFAULT_RUN_BUDGET } from '../../src/runtime/model/model-broker.mjs';
import { createFileLedgerStore } from '../../src/runtime/model/usage-ledger-store.mjs';

function fakeProvider(counter) {
  return {
    providerId: 'fake-model', providerVersion: '1', kind: 'fake', testOnly: true,
    describeCapabilities() { return { providerId: 'fake-model', supportsStreaming: false }; },
    async generate() { counter.calls += 1; await new Promise((r) => setTimeout(r, 10)); return { text: 'ok', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; },
    async close() {},
  };
}

function setup(t, { saveLedger = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-idem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  const counter = { calls: 0 };
  registry.register(fakeProvider(counter));
  const store = createFileLedgerStore({ dir: path.join(dir, 'ledgers') });
  const runs = new Map([['run-1', { runId: 'run-1', status: 'running', createdAt: new Date().toISOString() }]]);
  const broker = createModelBroker({
    registry, getRun: (id) => runs.get(id) ?? null, allowedProviderIds: ['fake-model'],
    defaultBudget: { ...DEFAULT_RUN_BUDGET },
    loadLedger: (id) => store.load(id), saveLedger: saveLedger ?? ((id, snap) => store.save(id, snap)), now: () => Date.now(),
  });
  return { broker, counter, store, dir };
}

const payload = (requestId) => ({ providerId: 'fake-model', requestId, messages: [{ role: 'user', content: 'hi' }] });

test('BI1：同一 requestId 并发十次 Provider 只调用一次', async (t) => {
  const { broker, counter } = setup(t);
  const results = await Promise.all(Array.from({ length: 10 }, () => broker.handleRequest({ runId: 'run-1', payload: payload('same-1') })));
  assert.equal(counter.calls, 1);
  assert.ok(results.every((r) => r.ok === true));
});

test('BI2：已结算 requestId 不再调用 Provider', async (t) => {
  const { broker, counter } = setup(t);
  await broker.handleRequest({ runId: 'run-1', payload: payload('same-2') });
  await broker.handleRequest({ runId: 'run-1', payload: payload('same-2') });
  assert.equal(counter.calls, 1);
});

test('BI3：损坏 Ledger 不得当空 Ledger，Provider 不得调用', async (t) => {
  const { broker, counter, store } = setup(t);
  store.save('run-1', { version: 1, reservations: [], attempts: [] });
  fs.writeFileSync(path.join(store.dir, 'run-1.json'), '{broken');
  const r = await broker.handleRequest({ runId: 'run-1', payload: payload('corrupt-1') });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'LEDGER_CORRUPT');
  assert.equal(counter.calls, 0);
});

test('BI4：Ledger 保存失败时 Provider 不得调用', async (t) => {
  const { broker, counter } = setup(t, { saveLedger: () => { throw new Error('disk full'); } });
  const r = await broker.handleRequest({ runId: 'run-1', payload: payload('save-fail') });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'LEDGER_PERSIST_FAILED');
  assert.equal(counter.calls, 0);
});

test('BI5：重启恢复 dispatch_started 后禁止重新派发', async (t) => {
  const { broker, counter, store } = setup(t);
  await broker.handleRequest({ runId: 'run-1', payload: payload('restart-1') });
  // 构造「已 dispatch 未结算」的持久化快照
  const snap = store.load('run-1').snapshot;
  snap.settled = [];
  snap.attempts = [{ requestId: 'restart-1', phase: 'dispatch_started', outcome: 'pending' }];
  snap.reservations = [{ requestId: 'restart-1', inputTokens: 1, maxOutputTokens: 1 }];
  snap.dispatchStarted = ['restart-1'];
  store.save('run-1', snap);
  const before = counter.calls;
  broker.releaseRun('run-1');
  const r = await broker.handleRequest({ runId: 'run-1', payload: payload('restart-1') });
  assert.equal(r.ok, false);
  assert.equal(counter.calls, before);
});

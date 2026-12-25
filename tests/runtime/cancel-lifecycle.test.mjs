import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installAgentEngine } from '../../src/runtime/adapters/controlled-worker/engine-install.mjs';
import { createControlledWorkerAdapter } from '../../src/runtime/adapters/controlled-worker/controlled-worker-adapter.mjs';
import { createModelProviderRegistry } from '../../src/runtime/model/provider-registry.mjs';
import { createFakeModelProvider } from '../../src/runtime/model/fake-model-provider.mjs';
import { createModelBroker } from '../../src/runtime/model/model-broker.mjs';

const WORKER = path.join(import.meta.dirname, '..', '..', 'src', 'runtime', 'adapters', 'controlled-worker', 'worker-entry.mjs');

function fakeSandbox(dir, { terminationUnknown = false } = {}) {
  const sandboxes = new Map();
  return {
    providerId: 'fake-sandbox',
    async verifyIsolation() { return { verified: true, osIsolated: true, checks: {} }; },
    async prepareSandbox({ runId }) {
      const workspace = path.join(dir, runId);
      fs.mkdirSync(path.join(workspace, 'outputs'), { recursive: true });
      fs.copyFileSync(WORKER, path.join(workspace, 'worker.mjs'));
      installAgentEngine({ workspace });
      const sandboxId = `fake-${runId}`;
      sandboxes.set(sandboxId, { workspace });
      return { sandboxId, workspace };
    },
    buildLaunchSpec({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      return { command: process.execPath, args: [path.join(s.workspace, 'worker.mjs'), s.workspace], cwd: s.workspace, env: {}, workspace: s.workspace };
    },
    async verifyStartRecord() { return { pid: process.pid, appContainer: true, inJob: true, jobAssigned: true }; },
    async stopSandbox() { return { processTerminated: !terminationUnknown, pidGone: !terminationUnknown, terminationUnknown }; },
    async destroySandbox({ sandboxId }) { if (terminationUnknown) return { destroyed: false, workspaceRemoved: false, terminationUnknown: true, ownershipRetained: true }; sandboxes.delete(sandboxId); return { destroyed: true, workspaceRemoved: true }; },
    async cancelSandbox() { return { cancelled: true }; },
    async inspectSandbox() { return { status: 'running' }; },
  };
}

test('CL1：取消等待中的模型请求 → confirmed cancelled，Waiter 清空', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({ responses: [() => new Promise(() => {})] }));
  const runs = new Map([['run-c1', { runId: 'run-c1', status: 'running' }]]);
  const broker = createModelBroker({ registry, getRun: (id) => runs.get(id) ?? null, allowedProviderIds: ['fake-model'], defaultBudget: { maxWallClockMs: 120000 } });
  const adapter = createControlledWorkerAdapter({
    sandboxProvider: fakeSandbox(dir), modelBroker: broker, providerId: 'fake-model', timeoutMs: 120000,
    onToolRequest: async () => ({ ok: true, result: 'x' }),
  });
  const promise = adapter.startRun({ runId: 'run-c1', text: 'hang', invocationContext: { runId: 'run-c1', committeeId: 'c1' }, proof: 'p' });
  await new Promise((r) => setTimeout(r, 250));
  const result = await adapter.cancelRun({ runId: 'run-c1' });
  const started = await promise.catch((e) => ({ status: e.code }));
  assert.equal(result.cancelled, true);
  assert.equal(result.status, 'cancelled');
  const record = adapter.__runsForTests().get('run-c1');
  assert.equal(record.bridge.pendingWaiterCount, 0);
  assert.equal(record.cleanup.destroyed, true);
  await adapter.close();
});

test('CL2：Worker 虚报 confirmed，但 Sandbox 终止未知 → 不得 cancelled', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cancel2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({ responses: [() => new Promise(() => {})] }));
  const runs = new Map([['run-c2', { runId: 'run-c2', status: 'running' }]]);
  const broker = createModelBroker({ registry, getRun: (id) => runs.get(id) ?? null, allowedProviderIds: ['fake-model'], defaultBudget: { maxWallClockMs: 120000 } });
  const adapter = createControlledWorkerAdapter({
    sandboxProvider: fakeSandbox(dir, { terminationUnknown: true }), modelBroker: broker,
    providerId: 'fake-model', timeoutMs: 120000, onToolRequest: async () => ({ ok: true, result: 'x' }),
  });
  const promise = adapter.startRun({ runId: 'run-c2', text: 'hang', invocationContext: { runId: 'run-c2', committeeId: 'c1' }, proof: 'p' });
  await new Promise((r) => setTimeout(r, 250));
  const record = adapter.__runsForTests().get('run-c2');
  record.bridge.waitFor = async () => ({ payload: { confirmed: true, drained: true } });
  const result = await adapter.cancelRun({ runId: 'run-c2' });
  await promise.catch(() => {});
  assert.equal(result.cancelled, false);
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(record.control.snapshot().cancellationState, 'cancellation_unknown');
  await adapter.close();
});

test('CL3：不可取消 Tool 已派发 → 取消后 outcome_unknown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cancel3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({
    responses: [{ text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { sourceId: 's1', path: 'a.md' }, cancellable: false }) }],
  }));
  const runs = new Map([['run-c3', { runId: 'run-c3', status: 'running' }]]);
  const broker = createModelBroker({ registry, getRun: (id) => runs.get(id) ?? null, allowedProviderIds: ['fake-model'], defaultBudget: { maxWallClockMs: 120000 } });
  let toolStarted;
  const toolStartedPromise = new Promise((r) => { toolStarted = r; });
  const adapter = createControlledWorkerAdapter({
    sandboxProvider: fakeSandbox(dir), modelBroker: broker, providerId: 'fake-model', timeoutMs: 120000,
    onToolRequest: async ({ signal }) => {
      toolStarted();
      await new Promise((r) => setTimeout(r, 400));
      return { ok: true, result: 'side-effect', signalAborted: signal.aborted };
    },
  });
  const promise = adapter.startRun({ runId: 'run-c3', text: 'x', invocationContext: { runId: 'run-c3', committeeId: 'c1' }, proof: 'p', metadata: { agentContext: { allowedTools: ['knowledge.read'], sessionId: 'session-cl3', principalId: 'p', committeeId: 'c1' } } });
  await toolStartedPromise;
  const record = adapter.__runsForTests().get('run-c3');
  // 覆盖 Worker 的取消确认，制造不可取消 Tool 进行中的场景
  record.bridge.waitFor = async () => ({ payload: { confirmed: true, drained: true } });
  const result = await adapter.cancelRun({ runId: 'run-c3' });
  await promise.catch(() => {});
  assert.equal(result.confirmed, false);
  assert.equal(result.status, 'outcome_unknown');
  assert.ok(result.nonCancellableRequestIds.length >= 1);
  await adapter.close();
});

test('CL4：并发两次 cancel 只执行一次有效清理', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cancel4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({ responses: [() => new Promise(() => {})] }));
  const runs = new Map([['run-c4', { runId: 'run-c4', status: 'running' }]]);
  const broker = createModelBroker({ registry, getRun: (id) => runs.get(id) ?? null, allowedProviderIds: ['fake-model'] });
  let stops = 0;
  const provider = fakeSandbox(dir);
  const origStop = provider.stopSandbox;
  provider.stopSandbox = async (a) => { stops += 1; return origStop(a); };
  const adapter = createControlledWorkerAdapter({ sandboxProvider: provider, modelBroker: broker, providerId: 'fake-model', timeoutMs: 120000 });
  const promise = adapter.startRun({ runId: 'run-c4', text: 'hang', invocationContext: { runId: 'run-c4', committeeId: 'c1' }, proof: 'p' });
  await new Promise((r) => setTimeout(r, 250));
  const [a, b] = await Promise.all([adapter.cancelRun({ runId: 'run-c4' }), adapter.cancelRun({ runId: 'run-c4' })]);
  await promise.catch(() => {});
  assert.equal(stops, 1);
  assert.equal(a.cancelled, true);
  assert.equal(b.cancelled, true);
  await adapter.close();
});

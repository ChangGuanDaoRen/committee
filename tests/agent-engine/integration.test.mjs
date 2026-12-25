// Committee Native Agent Engine × Controlled Worker 集成测试（无真实 OS 隔离）。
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

function fakeSandbox(dir) {
  const sandboxes = new Map();
  return {
    providerId: 'fake-sandbox', async verifyIsolation() { return { verified: true, osIsolated: true, checks: {} }; },
    async prepareSandbox({ runId }) {
      const workspace = path.join(dir, runId);
      fs.mkdirSync(path.join(workspace, 'outputs'), { recursive: true });
      fs.copyFileSync(WORKER, path.join(workspace, 'worker.mjs'));
      installAgentEngine({ workspace });
      const sandboxId = `fake-${runId}`; sandboxes.set(sandboxId, { workspace });
      return { sandboxId, workspace };
    },
    buildLaunchSpec({ sandboxId }) { const s = sandboxes.get(sandboxId); return { command: process.execPath, args: [path.join(s.workspace, 'worker.mjs'), s.workspace], cwd: s.workspace, env: {}, workspace: s.workspace }; },
    async verifyStartRecord() { return { pid: process.pid, appContainer: true, inJob: true, jobAssigned: true }; },
    async stopSandbox() { return { processTerminated: true, pidGone: true, terminationUnknown: false }; },
    async destroySandbox({ sandboxId }) { sandboxes.delete(sandboxId); return { destroyed: true, workspaceRemoved: true }; },
    async cancelSandbox() { return { cancelled: true }; },
    async inspectSandbox() { return { status: 'running' }; },
  };
}

test('INT1：Native Engine 多轮执行经 Controlled Worker（3 模型请求 / 2 工具）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-int-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({ responses: [
    { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.search', args: { query: 'poc' } }) },
    { text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'notes/a.md' } }) },
    { text: JSON.stringify({ type: 'final', text: '端到端研究报告' }) },
  ] }));
  const broker = createModelBroker({ registry, getRun: () => ({ status: 'running' }), allowedProviderIds: ['fake-model'] });
  const toolCalls = [];
  const adapter = createControlledWorkerAdapter({
    sandboxProvider: fakeSandbox(dir), modelBroker: broker, providerId: 'fake-model', timeoutMs: 60000,
    onToolRequest: async ({ toolId, args, toolCallId }) => { toolCalls.push({ toolId, args }); return { ok: true, result: { toolId, synthetic: true }, outcome: 'succeeded', invocationId: `inv-run-int-1-${toolCallId}` }; },
  });
  const started = await adapter.startRun({
    runId: 'run-int-1', text: '整理研究', invocationContext: { runId: 'run-int-1', committeeId: 'c1' }, proof: 'p',
    metadata: { agentContext: { allowedTools: ['knowledge.search', 'knowledge.read'], sessionId: 'sess-int-1', principalId: 'p-agent', committeeId: 'c1', workId: 'w1' } },
  });
  assert.equal(started.status, 'accepted');
  const finished = await adapter.waitForTerminal('run-int-1');
  assert.equal(finished.status, 'completed');
  assert.equal(toolCalls.length, 2);
  const events = await adapter.streamEvents('run-int-1');
  const agentEvents = events.events.filter((e) => e.kind === 'agent_event').map((e) => e.payload.event);
  const dispatched = agentEvents.filter((e) => e.eventType === 'AgentModelRequestDispatched');
  assert.ok(dispatched.length >= 3);
  assert.ok(dispatched.every((e) => typeof e.payload.requestId === 'string' && e.payload.requestId.startsWith('mreq-run-int-1-')));
  const toolResults = agentEvents.filter((e) => e.eventType === 'AgentToolResultReceived');
  assert.ok(toolResults.length >= 2);
  assert.ok(toolResults.every((e) => typeof e.payload.invocationId === 'string' && e.payload.invocationId.startsWith('inv-')), 'Tool Result 必须携带 Parent 真实 Invocation ID');
  assert.ok(!agentEvents.some((e) => e.eventType === 'AgentToolCallAuthorized'), 'Worker 不得自报授权通过');
  assert.ok(agentEvents.some((e) => e.eventType === 'AgentRunCompleted'));
  const artifacts = await adapter.collectArtifacts('run-int-1');
  assert.equal(artifacts.artifacts.length, 1);
  await adapter.close();
});

test('INT2：Worker 崩溃/退出不会伪造 completed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-int2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({ responses: [{ text: JSON.stringify({ type: 'final', text: 'ok' }) }] }));
  const broker = createModelBroker({ registry, getRun: () => ({ status: 'running' }), allowedProviderIds: ['fake-model'] });
  const adapter = createControlledWorkerAdapter({
    sandboxProvider: fakeSandbox(dir), modelBroker: broker, providerId: 'fake-model', timeoutMs: 60000,
    onToolRequest: async () => ({ ok: true }),
  });
  const started = await adapter.startRun({
    runId: 'run-int-2', text: 'x', invocationContext: { runId: 'run-int-2', committeeId: 'c1' }, proof: 'p',
    metadata: { agentContext: { allowedTools: [], sessionId: 'sess-int-2', principalId: 'p', committeeId: 'c1' } },
  });
  assert.equal(started.status, 'accepted');
  const record = adapter.__runsForTests().get('run-int-2');
  record.bridge.kill();
  const finished = await adapter.waitForTerminal('run-int-2');
  assert.ok(['outcome_unknown', 'failed'].includes(finished.status));
  await adapter.close();
});

test('INT3：Tool UNKNOWN 端到端传播到 Run outcome_unknown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-int3-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({ responses: [{ text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' } }) }] }));
  const broker = createModelBroker({ registry, getRun: () => ({ status: 'running' }), allowedProviderIds: ['fake-model'] });
  const adapter = createControlledWorkerAdapter({
    sandboxProvider: fakeSandbox(dir), modelBroker: broker, providerId: 'fake-model', timeoutMs: 60000,
    onToolRequest: async () => ({ ok: false, outcome: 'outcome_unknown', outcomeUnknown: true }),
  });
  await adapter.startRun({ runId: 'run-int-3', text: 'x', invocationContext: { runId: 'run-int-3', committeeId: 'c1' }, proof: 'p', metadata: { agentContext: { allowedToolIds: ['knowledge.read'], allowedSourceIds: [], sessionId: 's3', principalId: 'p', committeeId: 'c1' } } });
  const finished = await adapter.waitForTerminal('run-int-3');
  assert.equal(finished.status, 'outcome_unknown');
  await adapter.close();
});

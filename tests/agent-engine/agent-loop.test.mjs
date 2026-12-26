import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentEngine } from '../../src/agent-engine/index.mjs';

function scriptedEngine(responses, { tools = ['knowledge.search', 'knowledge.read'], invoker, checkpoint = async () => {}, limits = {} } = {}) {
  let index = 0;
  const events = [];
  const calls = [];
  const engine = createAgentEngine({
    modelClient: { generate: async () => ({ text: responses[Math.min(index++, responses.length - 1)], usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }) },
    toolInvoker: invoker ?? (async ({ toolId, args }) => { calls.push({ toolId, args }); return { ok: true, result: `result-of-${toolId}` }; }),
    tools: tools.map((toolId) => ({ toolId })),
    limits,
    onEvent: (e) => events.push(e),
    checkpoint,
  });
  return { engine, events, calls };
}
const task = { objective: '整理资料', workId: 'w1', allowedSources: ['s1'], allowedTools: ['knowledge.search', 'knowledge.read'] };
const agent = { principalId: 'p-agent', committeeId: 'c1', membershipId: 'm1' };

test('AL1：真正多轮：3 次模型请求 + 2 种工具 + 工具后继续推理', async () => {
  const checkpoints = [];
  const { engine, events, calls } = scriptedEngine([
    JSON.stringify({ type: 'tool_call', toolId: 'knowledge.search', args: { query: 'a' } }),
    JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' } }),
    JSON.stringify({ type: 'final', text: '研究报告完成' }),
  ], { checkpoint: async (c) => checkpoints.push(c) });
  const result = await engine.run({ runId: 'r1', sessionId: 's1', task, agent, sources: [{ sourceId: 's1', content: 'hello' }] });
  assert.equal(result.status, 'completed');
  assert.equal(result.modelRequests, 3);
  assert.equal(result.toolInvocations, 2);
  assert.equal(calls.length, 2);
  assert.equal(checkpoints.length >= 2, true);
  assert.ok(events.some((e) => e.eventType === 'AgentToolResultReceived' && e.payload.ok === true));
  assert.ok(events.some((e) => e.eventType === 'AgentRunCompleted'));
  assert.equal(result.stateHistory[0].to, 'created');
});

test('AL2：预算耗尽终止，不无限循环', async () => {
  const { engine } = scriptedEngine([JSON.stringify({ type: 'continue' })], { limits: { maxModelRequests: 2, maxAgentTurns: 5 } });
  const result = await engine.run({ runId: 'r1', sessionId: 's1', task, agent });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'AGENT_BUDGET_EXHAUSTED');
  assert.equal(result.modelRequests, 2);
});

test('AL3：非法 Action → failed，不执行工具', async () => {
  const calls = [];
  const { engine } = scriptedEngine(['{ this is not json }'], { invoker: async (a) => { calls.push(a); return { ok: true }; } });
  const result = await engine.run({ runId: 'r1', sessionId: 's1', task, agent });
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'AGENT_ACTION_INVALID');
  assert.equal(calls.length, 0);
});

test('AL4：工具拒绝 → failed；工具 UNKNOWN → outcome_unknown', async () => {
  const denied = scriptedEngine([JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: {} })], {
    invoker: async () => ({ ok: false, error: 'denied', reasonCodes: ['POLICY_DENIED'] }),
  });
  const r1 = await denied.engine.run({ runId: 'r1', sessionId: 's1', task, agent });
  assert.equal(r1.status, 'failed');
  assert.equal(r1.errorCode, 'AGENT_TOOL_DENIED');

  const unknown = scriptedEngine([JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: {} })], {
    invoker: async () => ({ ok: false, outcome: 'outcome_unknown', outcomeUnknown: true }),
  });
  const r2 = await unknown.engine.run({ runId: 'r2', sessionId: 's2', task, agent });
  assert.equal(r2.status, 'outcome_unknown');
  assert.equal(r2.errorCode, 'AGENT_TOOL_OUTCOME_UNKNOWN');
});

test('AL5：取消传递到 Agent Loop', async () => {
  const controller = new AbortController();
  const engine = createAgentEngine({
    modelClient: { generate: async () => new Promise((_, reject) => { setTimeout(() => reject(Object.assign(new Error('cancelled'), { code: 'AGENT_CANCELLED' })), 20); }) },
    toolInvoker: async () => ({ ok: true }),
    tools: [], limits: { maxModelRequests: 2 },
    onEvent: () => {},
  });
  const promise = engine.run({ runId: 'r1', sessionId: 's1', task, agent, signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  const result = await promise;
  assert.equal(result.status, 'cancelled');
});


test('AL6：resumeFrom 已完成 Tool Call 不重复执行', async () => {
  const calls = [];
  let index = 0;
  const responses = [
    JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'call-1' }),
    JSON.stringify({ type: 'final', text: 'resumed-done' }),
  ];
  const engine = createAgentEngine({
    modelClient: { generate: async () => ({ text: responses[Math.min(index++, 1)] }) },
    toolInvoker: async (a) => { calls.push(a); return { ok: true, result: 'should-not-run' }; },
    tools: [{ toolId: 'knowledge.read' }], limits: { maxModelRequests: 3 },
  });
  const result = await engine.run({ runId: 'r1', sessionId: 's1', task, agent, resumeFrom: {
    turn: 1, conversation: [{ role: 'user', content: 'x' }], completedToolCallIds: ['call-1'], settledModelRequestIds: ['mreq-r1-1'],
    deadlineAt: Date.now() + 30000, budget: { maxModelRequests: 4, maxToolInvocations: 4, maxAgentTurns: 4 },
    runId: 'r1', sessionId: 's1', engineBuildHash: null,
  } });
  assert.equal(result.status, 'completed');
  assert.equal(calls.length, 0);
  assert.ok(result.events.some((e) => e.eventType === 'AgentToolResultReceived' && e.payload.replayed === true));
});

test('AL7：模型请求超时传播为 outcome_unknown，不伪装 failed', async () => {
  const engine = createAgentEngine({
    modelClient: { generate: async () => { throw Object.assign(new Error('timeout'), { code: 'WORKER_REQUEST_TIMEOUT' }); } },
    toolInvoker: async () => ({ ok: true }), tools: [{ toolId: 'knowledge.read' }],
    limits: { maxModelRequests: 2 },
  });
  const result = await engine.run({ runId: 'r1', sessionId: 's1', task, agent });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.errorCode, 'AGENT_MODEL_TIMEOUT');
});

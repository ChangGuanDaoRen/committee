// POC-12.6：恢复 Deadline / Budget 连续性（Agent Loop 自身校验）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAgentEngine } from '../../src/agent-engine/index.mjs';
import { canonicalJson } from '../../src/agent-engine/contracts/canonical-json.mjs';

function sha256(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
const task = { objective: 'x', workId: null, allowedSources: [], allowedTools: ['knowledge.read'] };
const agent = { principalId: 'p1', committeeId: 'c1', membershipId: 'm1' };
const action = { type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'call-1' };

function baseResume(over = {}) {
  return {
    runId: 'r1', sessionId: 's1', turn: 1,
    conversation: [{ role: 'user', content: 'x' }],
    completedToolCallIds: [], settledModelRequestIds: ['mreq-r1-1'], toolResults: [],
    pendingAction: { requestId: 'mreq-r1-1', turn: 1, action, actionHash: sha256(canonicalJson(action)) },
    deadlineAt: Date.now() + 30000,
    budget: { maxModelRequests: 2, maxToolInvocations: 2, maxAgentTurns: 2, usedModelRequests: 1, usedToolInvocations: 0 },
    ...over,
  };
}

test('RB1：恢复时 Checkpoint Deadline 不可被调用者延长', async () => {
  const engine = createAgentEngine({ modelClient: { generate: async () => ({ text: JSON.stringify({ type: 'final', text: 'x' }) }) }, toolInvoker: async () => ({ ok: true, outcome: 'succeeded', invocationId: 'inv-r1-1', result: 'r' }), tools: [{ toolId: 'knowledge.read' }] });
  const deadline = Date.now() + 5000;
  const result = await engine.run({
    runId: 'r1', sessionId: 's1', task, agent,
    budget: { deadlineAt: Date.now() + 3600000, maxModelRequests: 99, maxToolInvocations: 99 },
    resumeFrom: baseResume({ deadlineAt: deadline, budget: { maxModelRequests: 1, maxToolInvocations: 1, maxAgentTurns: 1, usedModelRequests: 1, usedToolInvocations: 1 } }),
  });
  assert.notEqual(result.status, 'completed');
  assert.equal(result.errorCode, 'AGENT_BUDGET_EXHAUSTED');
});

test('RB2：恢复时 Model Request 预算不归零、不允许扩大', async () => {
  let calls = 0;
  const engine = createAgentEngine({
    modelClient: { generate: async () => { calls += 1; return { text: JSON.stringify({ type: 'final', text: 'x' }) }; } },
    toolInvoker: async () => ({ ok: true, outcome: 'succeeded', invocationId: 'inv-r1-1', result: 'r' }),
    tools: [{ toolId: 'knowledge.read' }],
  });
  const result = await engine.run({
    runId: 'r1', sessionId: 's1', task, agent,
    budget: { maxModelRequests: 99, maxToolInvocations: 99 },
    resumeFrom: baseResume({ budget: { maxModelRequests: 1, maxToolInvocations: 2, maxAgentTurns: 2, usedModelRequests: 1, usedToolInvocations: 1 } }),
  });
  assert.notEqual(result.status, 'completed');
  assert.equal(result.errorCode, 'AGENT_BUDGET_EXHAUSTED');
  assert.equal(calls, 0, '预算已用尽不得再请求模型');
});

test('RB3：Pending Tool 计入已用 Tool 预算，不能重启后重获额度', async () => {
  let toolCalls = 0;
  const engine = createAgentEngine({
    modelClient: { generate: async () => ({ text: JSON.stringify({ type: 'final', text: 'x' }) }) },
    toolInvoker: async () => { toolCalls += 1; return { ok: true, outcome: 'succeeded', invocationId: 'inv-x', result: 'r' }; },
    tools: [{ toolId: 'knowledge.read' }],
  });
  const result = await engine.run({
    runId: 'r1', sessionId: 's1', task, agent,
    budget: { maxModelRequests: 5, maxToolInvocations: 99 },
    resumeFrom: baseResume({
      pendingToolInvocationIds: ['call-1'],
      budget: { maxModelRequests: 2, maxToolInvocations: 1, maxAgentTurns: 2, usedModelRequests: 1, usedToolInvocations: 1 },
    }),
  });
  assert.notEqual(result.status, 'completed');
  assert.equal(result.errorCode, 'AGENT_BUDGET_EXHAUSTED');
  assert.equal(toolCalls, 0);
});

test('RB4：恢复 Deadline 已过期直接拒绝', async () => {
  const engine = createAgentEngine({ modelClient: { generate: async () => ({ text: 'x' }) }, toolInvoker: async () => ({ ok: true }), tools: [] });
  await assert.rejects(() => engine.run({
    runId: 'r1', sessionId: 's1', task, agent,
    resumeFrom: baseResume({ deadlineAt: Date.now() - 1000 }),
  }), (e) => e.code === 'AGENT_BUDGET_EXHAUSTED');
});

test('RB5：恢复 Run/Session/Engine Build 不一致拒绝', async () => {
  const engine = createAgentEngine({ modelClient: { generate: async () => ({ text: 'x' }) }, toolInvoker: async () => ({ ok: true }), tools: [] });
  await assert.rejects(() => engine.run({ runId: 'r2', sessionId: 's1', task, agent, resumeFrom: baseResume() }), (e) => e.code === 'AGENT_CHECKPOINT_INVALID');
  await assert.rejects(() => engine.run({ runId: 'r1', sessionId: 's2', task, agent, resumeFrom: baseResume() }), (e) => e.code === 'AGENT_CHECKPOINT_INVALID');
  await assert.rejects(() => engine.run({ runId: 'r1', sessionId: 's1', task, agent, engineBuildHash: 'a'.repeat(64), resumeFrom: baseResume({ engineBuildHash: 'b'.repeat(64) }) }), (e) => e.code === 'AGENT_CHECKPOINT_INVALID');
});

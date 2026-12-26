// POC-12.5：Model Response / Action 持久化与恢复边界（进程内）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAgentEngine } from '../../src/agent-engine/index.mjs';
import { canonicalJson } from '../../src/agent-engine/contracts/canonical-json.mjs';

function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
const task = { objective: '整理资料', workId: 'w1', allowedSources: [], allowedTools: ['knowledge.read'] };
const agent = { principalId: 'p1', committeeId: 'c1', membershipId: 'm1' };

test('DM1：模型返回后先持久化 Action Snapshot 与 action_persisted Checkpoint，再调用 Tool', async () => {
  const order = [];
  const checkpoints = [];
  const engine = createAgentEngine({
    modelClient: { generate: async () => ({ text: JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'call-1' }) }) },
    toolInvoker: async ({ toolCallId, invocationId }) => { order.push(`tool:${toolCallId}:${invocationId}`); return { ok: true, outcome: 'succeeded', invocationId, result: 'ok' }; },
    tools: [{ toolId: 'knowledge.read' }],
    onEvent: (e) => { if (e.eventType === 'AgentToolCallRequested') order.push('tool_requested'); },
    checkpoint: async (cp) => {
      order.push(`checkpoint:${cp.phase}`);
      checkpoints.push(cp);
      if (cp.phase === 'action_persisted') throw Object.assign(new Error('simulated crash after action persisted'), { code: 'TEST_STOP' });
    },
  });
  const result = await engine.run({ runId: 'r1', sessionId: 's1', task, agent, engineBuildHash: 'b'.repeat(64) });
  assert.equal(result.status, 'failed');
  const persisted = checkpoints.find((c) => c.phase === 'action_persisted');
  assert.ok(persisted, '必须写入 action_persisted Checkpoint');
  assert.equal(persisted.pendingAction.action.type, 'tool_call');
  assert.equal(persisted.pendingAction.requestId, 'mreq-r1-1');
  assert.equal(persisted.actionSnapshot.actionHash, sha256(canonicalJson(persisted.pendingAction.action)));
  assert.equal(persisted.actionSnapshot.responseHash, sha256(JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'call-1' })));
  assert.equal(persisted.settledModelRequestIds.includes('mreq-r1-1'), true);
  assert.equal(persisted.unsettledRequestIds.length, 0);
  assert.equal(order.includes('tool_requested'), false, 'Action 未落盘前不得调用 Tool');
});

test('DM2：Checkpoint 持久化失败不得报告成功（outcome_unknown）', async () => {
  const engine = createAgentEngine({
    modelClient: { generate: async () => ({ text: JSON.stringify({ type: 'final', text: 'done' }) }) },
    toolInvoker: async () => ({ ok: true }), tools: [],
    checkpoint: async (cp) => {
      if (cp.phase === 'action_persisted') throw Object.assign(new Error('SQLite busy'), { code: 'CHECKPOINT_PERSIST_FAILED' });
    },
  });
  const result = await engine.run({ runId: 'r2', sessionId: 's2', task, agent });
  assert.equal(result.status, 'outcome_unknown');
});

test('DM3：onEvent 必须是同步回调，返回 Promise 视为违约', async () => {
  const engine = createAgentEngine({
    modelClient: { generate: async () => ({ text: JSON.stringify({ type: 'final', text: 'done' }) }) },
    toolInvoker: async () => ({ ok: true }), tools: [],
    onEvent: async () => {},
  });
  await assert.rejects(() => engine.run({ runId: 'r3', sessionId: 's3', task, agent }),
    (e) => e.code === 'AGENT_EVENT_CALLBACK_ASYNC');
});

test('DM4：从 pendingAction final 恢复不重新调用模型，直接完成', async () => {
  let modelCalls = 0;
  const engine = createAgentEngine({
    modelClient: { generate: async () => { modelCalls += 1; return { text: JSON.stringify({ type: 'final', text: 'should-not-call' }) }; } },
    toolInvoker: async () => ({ ok: true }), tools: [],
  });
  const action = { type: 'final', text: '恢复完成' };
  const result = await engine.run({
    runId: 'r4', sessionId: 's4', task, agent,
    resumeFrom: {
      turn: 1, conversation: [{ role: 'user', content: 'x' }, { role: 'assistant', content: JSON.stringify(action) }],
      completedToolCallIds: [], settledModelRequestIds: ['mreq-r4-1'], toolResults: [],
      pendingAction: { requestId: 'mreq-r4-1', turn: 1, action, actionHash: sha256(canonicalJson(action)) },
      deadlineAt: Date.now() + 30000, budget: { maxModelRequests: 3, maxToolInvocations: 3, maxAgentTurns: 3 },
      runId: 'r4', sessionId: 's4', engineBuildHash: null,
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, '恢复完成');
  assert.equal(modelCalls, 0, '已结算模型请求不得重发');
});

test('DM5：yield 仍未开放，不得伪装 completed', async () => {
  const engine = createAgentEngine({
    modelClient: { generate: async () => ({ text: JSON.stringify({ type: 'yield', reason: 'waiting' }) }) },
    toolInvoker: async () => ({ ok: true }), tools: [],
  });
  const result = await engine.run({ runId: 'r5', sessionId: 's5', task, agent });
  assert.notEqual(result.status, 'completed');
  assert.equal(result.errorCode, 'AGENT_YIELD_UNSUPPORTED');
});

test('DM6：Action 已持久化但 Tool 未派发 → 恢复后正常派发并使用稳定 invocationId', async () => {
  const invoked = [];
  const action = { type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'call-7' };
  let modelCalls = 0;
  const engine = createAgentEngine({
    modelClient: { generate: async () => { modelCalls += 1; return { text: JSON.stringify({ type: 'final', text: 'done' }) }; } },
    toolInvoker: async ({ toolCallId, invocationId }) => { invoked.push({ toolCallId, invocationId }); return { ok: true, outcome: 'succeeded', invocationId, result: 'r' }; },
    tools: [{ toolId: 'knowledge.read' }],
  });
  const result = await engine.run({
    runId: 'r6', sessionId: 's6', task, agent,
    resumeFrom: {
      turn: 1, conversation: [{ role: 'user', content: 'x' }, { role: 'assistant', content: JSON.stringify(action) }],
      completedToolCallIds: [], settledModelRequestIds: ['mreq-r6-1'], toolResults: [],
      pendingAction: { requestId: 'mreq-r6-1', turn: 1, action, actionHash: sha256(canonicalJson(action)) },
      deadlineAt: Date.now() + 30000, budget: { maxModelRequests: 3, maxToolInvocations: 3, maxAgentTurns: 3 },
      runId: 'r6', sessionId: 's6', engineBuildHash: null,
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].toolCallId, 'call-7');
  assert.match(invoked[0].invocationId, /^inv-r6-[0-9a-f]{16}$/);
  assert.equal(modelCalls, 1, '只需下一轮模型请求');
});

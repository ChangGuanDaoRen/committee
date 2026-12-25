import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentToolRegistry, validateToolCall } from '../../src/agent-engine/index.mjs';

test('TR1：Registry 只暴露注入工具，模型不能添加', () => {
  const r = createAgentToolRegistry({ tools: [{ toolId: 'knowledge.read' }] });
  assert.equal(r.has('knowledge.read'), true);
  assert.equal(r.has('shell'), false);
  assert.throws(() => validateToolCall({ type: 'tool_call', toolId: 'shell', args: {} }, { registry: r }), /不在 Agent 可见范围/);
});

test('TR2：可信字段注入拒绝', () => {
  const r = createAgentToolRegistry({ tools: [{ toolId: 'knowledge.read' }] });
  for (const key of ['principalId', 'committeeId', 'mandateIds', 'proof', 'authorization']) {
    assert.throws(() => validateToolCall({ type: 'tool_call', toolId: 'knowledge.read', args: { [key]: 'x' } }, { registry: r }), /不允许字段/);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAction, parseAction, ENGINE_ERROR } from '../../src/agent-engine/index.mjs';

test('AS1：合法 Action 五种类型', () => {
  assert.deepEqual(validateAction({ type: 'final', text: 'done' }), { type: 'final', text: 'done' });
  assert.equal(validateAction({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' } }).toolId, 'knowledge.read');
  assert.equal(validateAction({ type: 'continue' }).type, 'continue');
  assert.equal(validateAction({ type: 'yield', reason: 'waiting' }).type, 'yield');
  assert.equal(validateAction({ type: 'error', errorCode: 'E1' }).type, 'error');
});

test('AS2：未知字段/类型/超大内容/非法 JSON 一律拒绝', () => {
  assert.throws(() => validateAction({ type: 'final', text: 'x', extra: 1 }), (e) => e.code === ENGINE_ERROR.INVALID_ACTION);
  assert.throws(() => validateAction({ type: 'shell', command: 'whoami' }), (e) => e.code === ENGINE_ERROR.ACTION_UNKNOWN_TYPE);
  assert.throws(() => validateAction({ type: 'final', text: 'x'.repeat(70000) }), (e) => e.code === ENGINE_ERROR.ACTION_TOO_LARGE);
  assert.throws(() => validateAction({ type: 'tool_call', toolId: 'x; rm -rf /', args: {} }), (e) => e.code === ENGINE_ERROR.INVALID_ACTION);
  assert.throws(() => parseAction('not json'), (e) => e.code === ENGINE_ERROR.INVALID_ACTION);
});

test('AS3：Action 不携带身份/授权可信字段的解析通道', () => {
  const a = validateAction({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' } });
  assert.equal(a.principalId, undefined);
  assert.equal(a.committeeId, undefined);
});

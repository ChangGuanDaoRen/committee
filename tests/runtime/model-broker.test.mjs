// Model Broker 测试（POC-12）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelProviderRegistry } from '../../src/runtime/model/provider-registry.mjs';
import { createFakeModelProvider } from '../../src/runtime/model/fake-model-provider.mjs';
import { createModelBroker, DEFAULT_RUN_BUDGET } from '../../src/runtime/model/model-broker.mjs';
import { MODEL_ERROR } from '../../src/runtime/model/model-errors.mjs';

function setup({ status = 'running', budget = {}, responses = [{ text: 'hello' }] } = {}) {
  const registry = createModelProviderRegistry({ mode: 'test_only' });
  registry.register(createFakeModelProvider({ responses }));
  const runs = new Map([['run-1', { runId: 'run-1', status }]]);
  const broker = createModelBroker({
    registry,
    getRun: (runId) => runs.get(runId) ?? null,
    allowedProviderIds: ['fake-model'],
    defaultBudget: budget,
    now: () => 1000,
  });
  return { registry, broker, runs };
}

test('MB1：允许的 Provider 返回文本与用量', async () => {
  const { broker } = setup();
  const r = await broker.handleRequest({
    runId: 'run-1',
    payload: { providerId: 'fake-model', messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 32 },
  });
  assert.equal(r.ok, true);
  assert.equal(r.response.text, 'hello');
  assert.equal(r.response.providerId, 'fake-model');
  assert.ok(r.budget.usedModelRequests === 1);
});

test('MB2：拒绝 Agent 指定 endpoint/baseURL/headers/apiKey', async () => {
  const { broker } = setup();
  for (const extra of [{ baseURL: 'http://evil' }, { headers: { a: 'b' } }, { apiKey: 'x' }, { url: 'http://x' }]) {
    const r = await broker.handleRequest({
      runId: 'run-1',
      payload: { providerId: 'fake-model', messages: [{ role: 'user', content: 'hi' }], ...extra },
    });
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, MODEL_ERROR.ENDPOINT_FORBIDDEN);
  }
});

test('MB3：Provider 不在允许列表时拒绝', async () => {
  const { broker } = setup();
  const r = await broker.handleRequest({
    runId: 'run-1',
    payload: { providerId: 'other-provider', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, MODEL_ERROR.PROVIDER_NOT_ALLOWED);
});

test('MB4：Run 非活跃状态拒绝模型请求', async () => {
  const { broker } = setup({ status: 'completed' });
  const r = await broker.handleRequest({
    runId: 'run-1',
    payload: { providerId: 'fake-model', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, MODEL_ERROR.RUN_NOT_ACTIVE);
});

test('MB5：请求数预算超限拒绝', async () => {
  const { broker } = setup({ budget: { maxModelRequests: 1 } });
  const payload = { providerId: 'fake-model', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal((await broker.handleRequest({ runId: 'run-1', payload })).ok, true);
  const second = await broker.handleRequest({ runId: 'run-1', payload });
  assert.equal(second.ok, false);
  assert.equal(second.errorCode, MODEL_ERROR.BUDGET_EXCEEDED);
});

test('MB6：Token 预算超限拒绝', async () => {
  const { broker } = setup({ budget: { maxInputTokens: 2, maxOutputTokens: 2, maxTotalTokens: 5 } });
  const r = await broker.handleRequest({
    runId: 'run-1',
    payload: { providerId: 'fake-model', messages: [{ role: 'user', content: 'a'.repeat(100) }] },
  });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, MODEL_ERROR.BUDGET_EXCEEDED);
});

test('MB7：非法消息结构拒绝', async () => {
  const { broker } = setup();
  for (const messages of [[], [{ role: 1, content: 'x' }], 'nope']) {
    const r = await broker.handleRequest({
      runId: 'run-1', payload: { providerId: 'fake-model', messages },
    });
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, MODEL_ERROR.REQUEST_INVALID);
  }
});

test('MB8：默认预算包含必需字段', () => {
  for (const key of ['maxModelRequests', 'maxInputTokens', 'maxOutputTokens', 'maxTotalTokens',
    'maxWallClockMs', 'maxOutputBytes', 'maxArtifactBytes', 'maxToolInvocations', 'maxConcurrentRuns']) {
    assert.ok(key in DEFAULT_RUN_BUDGET, `缺少预算字段 ${key}`);
  }
});

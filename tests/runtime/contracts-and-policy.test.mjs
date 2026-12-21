// Runtime 合同、Manifest、Registry 与 Policy Gate 测试（POC-04）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAdapterContract, REQUIRED_ADAPTER_METHODS, RUNTIME_ERROR, assertCleanInvocationContext } from '../../src/runtime/contracts.mjs';
import { validateManifest, hasCapability, assertCapability } from '../../src/runtime/capability-manifest.mjs';
import { createAdapterRegistry } from '../../src/runtime/adapter-registry.mjs';
import { evaluateRuntimePolicy } from '../../src/runtime/runtime-policy-gate.mjs';
import { createFakeRuntimeAdapter } from '../../src/runtime/adapters/fake-runtime-adapter.mjs';

function baseManifest(over = {}) {
  return {
    adapterId: 'fake', adapterVersion: '1.0.0',
    runtimeName: 'fake-runtime', runtimeVersion: '1.0.0', protocolVersion: 1,
    capabilities: {
      textGeneration: true, streaming: true, cancellation: true, resume: true,
      inspect: true, artifactCollection: true, gatewayProxyOnly: true,
      nativeTools: false, directFileAccessTools: false, directProcessExecution: false,
      mcpTools: false, networkTools: false,
      ...over,
    },
  };
}

// ---- 合同 ----

test('RC1：Fake Adapter 满足全部必需方法', () => {
  const a = createFakeRuntimeAdapter();
  const r = validateAdapterContract(a);
  assert.equal(r.ok, true, r.problems.join('；'));
});

test('RC2：缺少必需方法被识别', () => {
  const r = validateAdapterContract({ describeCapabilities() {} });
  assert.equal(r.ok, false);
  for (const m of REQUIRED_ADAPTER_METHODS) {
    if (m !== 'describeCapabilities') {
      assert.ok(r.problems.some((p) => p.includes(m)), `应报告缺少 ${m}`);
    }
  }
});

test('RC3：InvocationContext 不得含底层事实域或凭据', () => {
  for (const key of ['store', 'db', 'journal', 'apiKey', 'privateKey', 'org']) {
    assert.throws(() => assertCleanInvocationContext({ runId: 'r', [key]: {} }),
      (e) => e.code === RUNTIME_ERROR.CONTRACT_VIOLATION, `应拒绝 ${key}`);
  }
  assert.doesNotThrow(() => assertCleanInvocationContext({ runId: 'r', principalId: 'p' }));
});

// ---- Manifest ----

test('RM1：合法 manifest 通过', () => {
  const m = validateManifest(baseManifest());
  assert.equal(m.adapterId, 'fake');
  assert.equal(hasCapability(m, 'resume'), true);
});

test('RM2：缺失能力默认为 false', () => {
  const m = validateManifest({ ...baseManifest(), capabilities: { gatewayProxyOnly: true } });
  for (const name of ['textGeneration', 'streaming', 'cancellation', 'resume', 'inspect']) {
    assert.equal(hasCapability(m, name), false, `${name} 应为 false`);
  }
});

test('RM3：unknown 不等于 true', () => {
  const m = validateManifest(baseManifest({ resume: 'unknown' }));
  assert.equal(hasCapability(m, 'resume'), false);
  assert.throws(() => assertCapability(m, 'resume'), (e) => e.code === RUNTIME_ERROR.CAPABILITY_UNSUPPORTED);
});

test('RM4：原生能力声明 true 被拒绝', () => {
  for (const cap of ['nativeTools', 'directFileAccessTools', 'directProcessExecution', 'mcpTools', 'networkTools']) {
    assert.throws(() => validateManifest(baseManifest({ [cap]: true })),
      (e) => e.code === RUNTIME_ERROR.GATEWAY_ONLY_VIOLATION, `${cap}=true 应被拒绝`);
  }
});

test('RM5：gatewayProxyOnly 必须为 true', () => {
  assert.throws(() => validateManifest(baseManifest({ gatewayProxyOnly: false })),
    (e) => e.code === RUNTIME_ERROR.GATEWAY_ONLY_VIOLATION);
  assert.throws(() => validateManifest(baseManifest({ gatewayProxyOnly: 'unknown' })),
    (e) => e.code === RUNTIME_ERROR.GATEWAY_ONLY_VIOLATION);
});

test('RM6：缺字段与非对象被拒绝', () => {
  assert.throws(() => validateManifest(null), (e) => e.code === RUNTIME_ERROR.MANIFEST_INVALID);
  assert.throws(() => validateManifest({ ...baseManifest(), adapterId: '' }),
    (e) => e.code === RUNTIME_ERROR.MANIFEST_INVALID);
  assert.throws(() => validateManifest({ ...baseManifest(), protocolVersion: 0 }),
    (e) => e.code === RUNTIME_ERROR.MANIFEST_INVALID);
});

test('RM7：非法能力值被拒绝', () => {
  assert.throws(() => validateManifest(baseManifest({ streaming: 'yes' })),
    (e) => e.code === RUNTIME_ERROR.MANIFEST_INVALID);
});

// ---- Registry ----

test('RR1：注册与解析', async () => {
  const reg = createAdapterRegistry({ allowTestAdapters: true });
  const a = createFakeRuntimeAdapter();
  reg.register({ adapter: a, manifest: baseManifest(), testOnly: true, identity: { adapterId: 'fake' } });
  assert.equal(reg.has('fake'), true);
  const { record, attested } = await reg.resolveForRun('fake');
  assert.equal(record.adapterId, 'fake');
  assert.equal(attested.adapterId, 'fake');
});

test('RR2：重复注册被拒绝', () => {
  const reg = createAdapterRegistry({ allowTestAdapters: true });
  const a = createFakeRuntimeAdapter();
  reg.register({ adapter: a, manifest: baseManifest(), testOnly: true });
  assert.throws(() => reg.register({ adapter: createFakeRuntimeAdapter(), manifest: baseManifest(), testOnly: true }),
    (e) => e.code === RUNTIME_ERROR.MANIFEST_INVALID);
});

test('RR3：未注册 Adapter 被拒绝', async () => {
  const reg = createAdapterRegistry();
  await assert.rejects(() => reg.resolveForRun('nope'), (e) => e.code === RUNTIME_ERROR.ADAPTER_NOT_FOUND);
});

test('RR4：未启用 Adapter 被拒绝', async () => {
  const reg = createAdapterRegistry({ allowTestAdapters: true });
  reg.register({ adapter: createFakeRuntimeAdapter(), manifest: baseManifest(), enabled: false, testOnly: true });
  await assert.rejects(() => reg.resolveForRun('fake'), (e) => e.code === RUNTIME_ERROR.ADAPTER_DISABLED);
});

test('RR5：testOnly adapter 需要显式允许', () => {
  const reg = createAdapterRegistry({ allowTestAdapters: false });
  assert.throws(() => reg.register({
    adapter: createFakeRuntimeAdapter(), manifest: baseManifest(), testOnly: true,
  }), (e) => e.code === RUNTIME_ERROR.ADAPTER_DISABLED);
});

test('RR6：身份不匹配被拒绝', async () => {
  const reg = createAdapterRegistry({ allowTestAdapters: true });
  reg.register({
    adapter: createFakeRuntimeAdapter(), manifest: baseManifest(), testOnly: true,
    identity: { adapterId: 'fake', identityKind: 'not-synthetic' },
  });
  await assert.rejects(() => reg.resolveForRun('fake'),
    (e) => e.code === RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED);
});

test('RR7：合同不合规的 Adapter 无法注册', () => {
  const reg = createAdapterRegistry({ allowTestAdapters: true });
  assert.throws(() => reg.register({
    adapter: { describeCapabilities() { return baseManifest(); } },
    manifest: baseManifest(), testOnly: true,
  }), (e) => e.code === RUNTIME_ERROR.CONTRACT_VIOLATION);
});

// ---- Policy Gate ----

function record(over = {}) {
  return {
    adapterId: 'fake',
    enabled: true,
    testOnly: true,
    manifest: validateManifest(baseManifest(over)),
  };
}

test('RP1：正常 test_only 通过', () => {
  const d = evaluateRuntimePolicy({ mode: 'test_only', adapterRecord: record(), attested: { adapterId: 'fake' } });
  assert.equal(d.outcome, 'allow');
});

test('RP2：生产模式不接受 testOnly adapter', () => {
  const d = evaluateRuntimePolicy({ mode: 'production_locked', adapterRecord: record(), attested: { adapterId: 'fake' } });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('RUNTIME_POLICY_ADAPTER_TEST_ONLY'));
});

test('RP3：无 adapter / 未启用 / 身份不符', () => {
  assert.equal(evaluateRuntimePolicy({ mode: 'test_only', adapterRecord: null, attested: null }).outcome, 'deny');
  assert.equal(evaluateRuntimePolicy({
    mode: 'test_only', adapterRecord: { ...record(), enabled: false }, attested: { adapterId: 'fake' },
  }).outcome, 'deny');
  assert.equal(evaluateRuntimePolicy({
    mode: 'test_only', adapterRecord: record(), attested: { adapterId: 'other' },
  }).outcome, 'deny');
});

test('RP4：非 runtime.* 动作被拒绝', () => {
  const d = evaluateRuntimePolicy({
    mode: 'test_only', adapterRecord: record(), attested: { adapterId: 'fake' }, action: 'tool.invoke.read',
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('RUNTIME_POLICY_ACTION_NOT_ALLOWED'));
});

test('RP5：风险超过上限被拒绝', () => {
  assert.equal(evaluateRuntimePolicy({
    mode: 'test_only', adapterRecord: record(), attested: { adapterId: 'fake' }, riskLevel: 'high',
  }).outcome, 'deny');
});

test('RP6：未知风险等级被拒绝（fail-closed）', () => {
  assert.equal(evaluateRuntimePolicy({
    mode: 'test_only', adapterRecord: record(), attested: { adapterId: 'fake' }, riskLevel: 'critical',
  }).outcome, 'deny');
});

test('RP7：启动需要 textGeneration', () => {
  assert.equal(evaluateRuntimePolicy({
    mode: 'test_only', adapterRecord: record({ textGeneration: false }), attested: { adapterId: 'fake' },
  }).outcome, 'deny');
  // 查询类动作不需要 textGeneration
  assert.equal(evaluateRuntimePolicy({
    mode: 'test_only', adapterRecord: record({ textGeneration: false }), attested: { adapterId: 'fake' },
    action: 'runtime.run.inspect',
  }).outcome, 'allow');
});

test('RP8：评估异常不 fail-open', () => {
  const broken = { adapterId: 'fake', enabled: true, testOnly: true, manifest: null };
  const d = evaluateRuntimePolicy({ mode: 'test_only', adapterRecord: broken, attested: { adapterId: 'fake' } });
  assert.equal(d.outcome, 'deny');
});

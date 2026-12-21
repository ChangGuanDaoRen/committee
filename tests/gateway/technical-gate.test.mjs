// Technical Tool Gate 测试（POC-03）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulatedToolRegistry } from '../../src/gateway/tool-registry.mjs';
import { evaluateTechnicalPolicy } from '../../src/gateway/technical-policy-gate.mjs';

const registry = createSimulatedToolRegistry().registry;

test('TG1：已注册工具通过', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', action: 'tool.invoke.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'allow');
  assert.equal(d.approval, 'not_required', 'low 风险不需要审批');
});

test('TG2：未注册工具拒绝', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.delete', action: 'tool.invoke.read', args: {},
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_UNKNOWN_TOOL'));
});

test('TG3：不在白名单的工具拒绝', () => {
  // 即使注册表里有，也要在白名单内
  const custom = createSimulatedToolRegistry().registry;
  const d = evaluateTechnicalPolicy({
    registry: custom, toolId: 'evil.tool', action: 'tool.invoke.read', args: {},
  });
  assert.equal(d.outcome, 'deny');
});

test('TG4：工具版本不匹配拒绝', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', toolVersion: '9.9.9', action: 'tool.invoke.read',
    args: { resourceId: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_UNKNOWN_TOOL'));
});

test('TG5：参数 schema 不匹配拒绝（缺必填）', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', action: 'tool.invoke.read', args: {},
  });
  assert.equal(d.outcome, 'deny');
});

test('TG6：未声明的参数拒绝', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', action: 'tool.invoke.read',
    args: { resourceId: 'doc-1', sneaky: 'x' },
  });
  assert.equal(d.outcome, 'deny');
});

test('TG7：参数超长拒绝', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.write', action: 'tool.invoke.write',
    args: { resourceId: 'doc-1', payload: 'x'.repeat(70000) },
  });
  assert.equal(d.outcome, 'deny');
});

test('TG8：路径穿越拒绝', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', action: 'tool.invoke.read',
    args: { resourceId: '../../etc/passwd' }, resource: { type: 'demo', id: '../../etc/passwd' },
  });
  assert.equal(d.outcome, 'deny');
});

test('TG9：绝对路径拒绝', () => {
  for (const bad of ['C:\\Windows\\system32', '/etc/passwd', '\\\\server\\share']) {
    const d = evaluateTechnicalPolicy({
      registry, toolId: 'demo.read', action: 'tool.invoke.read',
      args: { resourceId: bad }, resource: { type: 'demo', id: bad },
    });
    assert.equal(d.outcome, 'deny', `${bad} 应被拒绝`);
  }
});

test('TG10：风险等级不得降级', () => {
  // demo.process 声明 high，调用方谎称 low
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.process', action: 'tool.invoke.process',
    args: { command: 'ls' }, riskLevel: 'low',
  });
  assert.equal(d.outcome, 'deny');
});

test('TG11：action 与工具声明不一致拒绝', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', action: 'tool.invoke.write',
    args: { resourceId: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny');
});

test('TG12：medium / high 风险需要审批', () => {
  const w = evaluateTechnicalPolicy({
    registry, toolId: 'demo.write', action: 'tool.invoke.write',
    args: { resourceId: 'doc-1', payload: 'hi' }, resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(w.outcome, 'allow');
  assert.equal(w.approval, 'required');

  const p = evaluateTechnicalPolicy({
    registry, toolId: 'demo.process', action: 'tool.invoke.process',
    args: { command: 'ls' }, resource: { type: 'demo', id: 'proc-1' },
  });
  assert.equal(p.outcome, 'allow');
  assert.equal(p.approval, 'required');
});

test('TG13：超时上限拒绝', () => {
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.process', action: 'tool.invoke.process',
    args: { command: 'ls' }, timeoutMs: 60000,
  });
  assert.equal(d.outcome, 'deny');
});

test('TG14：技术门禁异常不 fail-open', () => {
  const brokenRegistry = {
    validateInvocation() { throw new Error('registry exploded'); },
  };
  const d = evaluateTechnicalPolicy({
    registry: brokenRegistry, toolId: 'demo.read', action: 'tool.invoke.read', args: {},
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_POLICY_EVALUATION_FAILED'));
});

test('TG16：未启用工具拒绝', () => {
  const custom = createSimulatedToolRegistry();
  // 注册一个 enabled=false 的工具
  custom.registry.register({
    toolId: 'demo.disabled', version: '1.0.0', riskLevel: 'low',
    action: 'tool.invoke.read', argsSchema: {}, enabled: false,
    handler: async () => ({ ok: true }),
  });
  const d = evaluateTechnicalPolicy({
    registry: custom.registry, toolId: 'demo.disabled', action: 'tool.invoke.read', args: {},
  });
  assert.equal(d.outcome, 'deny');
  assert.ok(d.reasonCodes.includes('AUTH_UNKNOWN_TOOL'));
});

test('TG17：未知资源类型拒绝（fail-closed）', () => {
  // demo.read 声明只接受 resourceType=demo
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', action: 'tool.invoke.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'unknown-type', id: 'doc-1' },
  });
  assert.equal(d.outcome, 'deny');
});

test('TG18：resource 缺失时资源约束不 fail-open', () => {
  // 工具声明了 resourceTypes，请求却不给 resource → 必须拒绝
  const d = evaluateTechnicalPolicy({
    registry, toolId: 'demo.read', action: 'tool.invoke.read',
    args: { resourceId: 'doc-1' }, resource: null,
  });
  assert.equal(d.outcome, 'deny', 'resource 缺失不得跳过资源约束');
});

test('TG15：模拟工具不产生真实副作用', async () => {
  const sim = createSimulatedToolRegistry();
  const tool = sim.registry.get('demo.write');
  const result = await tool.handler({ args: { resourceId: 'doc-1', payload: 'hello' } });
  assert.equal(result.simulated, true);
  assert.equal(result.ok, true);
  // 只记录了调用，没有写任何真实文件
  assert.equal(sim.__invocationsForTests().length, 1);
});

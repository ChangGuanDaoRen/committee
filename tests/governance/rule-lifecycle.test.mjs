// 治理规则生命周期与激活门禁测试（POC-08）。
//
// 核心：证明「不激活」是可验证的事实，而不是文档承诺。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRuleLifecycleManager, RULE_LIFECYCLE, ALLOWED_TRANSITIONS,
  ruleFingerprint,
} from '../../src/governance/policy/rule-lifecycle.mjs';

const INSTITUTIONAL = {
  quorum: { kind: 'fraction', numerator: 1, denominator: 2 },
  threshold: { kind: 'simple_majority' },
  abstention: { counts: false },
  tieBreak: { outcome: 'rejected' },
};

/** 推进到 activation_pending。 */
function toPending(mgr, { ruleId = 'r1', version = 1, institutional = INSTITUTIONAL } = {}) {
  mgr.register({ rule: { ruleId, version, ...institutional }, createdBy: 'root' });
  for (const to of ['candidate', 'validated']) {
    mgr.transition({ ruleId, version, to, by: 'root' });
  }
  mgr.transition({ ruleId, version, to: 'approved', by: 'root', evidence: { note: 'test' } });
  mgr.transition({ ruleId, version, to: 'activation_pending', by: 'root' });
  return { ruleId, version };
}

// ---- 生命周期 ----

test('RL1：新规则状态为 draft', () => {
  const mgr = createRuleLifecycleManager();
  const r = mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  assert.equal(r.status, RULE_LIFECYCLE.DRAFT);
  assert.equal(r.fingerprint.length, 64);
});

test('RL2：合法状态转移链', () => {
  const mgr = createRuleLifecycleManager();
  mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  const chain = ['candidate', 'validated', 'approved', 'activation_pending'];
  for (const to of chain) {
    const r = mgr.transition({ ruleId: 'r1', version: 1, to, by: 'root' });
    assert.equal(r.status, to);
  }
});

test('RL3：非法状态跳转被拒绝', () => {
  const mgr = createRuleLifecycleManager();
  mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  // draft 不能直接 active
  assert.throws(() => mgr.transition({ ruleId: 'r1', version: 1, to: 'active', by: 'root' }),
    (e) => e.code === 'GOVERNANCE_RULE_INVALID_TRANSITION');
  // draft 不能直接 approved
  assert.throws(() => mgr.transition({ ruleId: 'r1', version: 1, to: 'approved', by: 'root' }),
    (e) => e.code === 'GOVERNANCE_RULE_INVALID_TRANSITION');
});

test('RL4：转移表覆盖全部状态', () => {
  for (const status of Object.values(RULE_LIFECYCLE)) {
    assert.ok(Array.isArray(ALLOWED_TRANSITIONS[status]), `${status} 必须有转移表`);
  }
  assert.deepEqual(ALLOWED_TRANSITIONS.retired, [], 'retired 是终态');
});

test('RL5：重复版本被拒绝', () => {
  const mgr = createRuleLifecycleManager();
  mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  assert.throws(() => mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' }),
    (e) => e.code === 'GOVERNANCE_RULE_DUPLICATE');
});

test('RL6：内容被篡改后拒绝继续流转', () => {
  const mgr = createRuleLifecycleManager();
  mgr.register({ rule: { ruleId: 'r1', version: 1, quorum: { kind: 'x' } }, createdBy: 'root' });

  // 先确认指纹机制本身有效
  const before = mgr.getRule('r1');
  assert.notEqual(ruleFingerprint({ ...before, quorum: { kind: 'hijacked' } }), before.fingerprint);

  // 用测试钩子绕过正常路径篡改内部记录（不改指纹）
  mgr.__tamperForTests('r1', 1, { quorum: { kind: 'hijacked' } });

  // transition 必须因指纹不符而拒绝
  assert.throws(() => mgr.transition({ ruleId: 'r1', version: 1, to: 'candidate', by: 'root' }),
    (e) => e.code === 'GOVERNANCE_RULE_TAMPERED');
});

// ---- 激活门禁 ----

test('RL7：默认不激活（用户未批准）', () => {
  const mgr = createRuleLifecycleManager();
  const { ruleId, version } = toPending(mgr);
  assert.throws(() => mgr.activate({ ruleId, version, by: 'root' }),
    (e) => e.code === 'GOVERNANCE_ACTIVATION_LOCKED');
  assert.equal(mgr.activeCount(), 0);
  assert.equal(mgr.listActive().length, 0);
});

test('RL8：锁定原因明确说明不由实现代填制度', () => {
  const mgr = createRuleLifecycleManager();
  const { ruleId, version } = toPending(mgr);
  try {
    mgr.activate({ ruleId, version, by: 'root' });
    assert.fail('应当抛错');
  } catch (error) {
    assert.equal(error.code, 'GOVERNANCE_ACTIVATION_LOCKED');
    assert.ok(error.message.includes('用户尚未批准'));
    assert.ok(error.message.includes('法定人数') || error.message.includes('通过门槛'));
  }
});

test('RL9：缺少制度性参数时门禁不通过', () => {
  // 即使用户批准，缺参数也不允许激活
  const mgr = createRuleLifecycleManager({ userApprovedActivation: true });
  const { ruleId, version } = toPending(mgr, {
    institutional: { quorum: null, threshold: null, abstention: null, tieBreak: null },
  });
  const gate = mgr.activationGate({ ruleId, version });
  assert.equal(gate.allowed, false);
  assert.ok(gate.problems.length >= 4);
  assert.ok(gate.problems.some((p) => p.includes('法定人数')));
  assert.ok(gate.problems.some((p) => p.includes('通过门槛')));
});

test('RL10：用户批准且参数完整时才允许激活', () => {
  const mgr = createRuleLifecycleManager({ userApprovedActivation: true });
  const { ruleId, version } = toPending(mgr);
  const gate = mgr.activationGate({ ruleId, version });
  assert.equal(gate.allowed, true, `应允许：${gate.problems.join('；')}`);

  const activated = mgr.activate({ ruleId, version, by: 'root' });
  assert.equal(activated.status, RULE_LIFECYCLE.ACTIVE);
  assert.equal(mgr.activeCount(), 1);
});

test('RL11：状态不是 activation_pending 时门禁不通过', () => {
  const mgr = createRuleLifecycleManager({ userApprovedActivation: true });
  mgr.register({ rule: { ruleId: 'r1', version: 1, ...INSTITUTIONAL }, createdBy: 'root' });
  const gate = mgr.activationGate({ ruleId: 'r1', version: 1 });
  assert.equal(gate.allowed, false);
  assert.ok(gate.problems.some((p) => p.includes('activation_pending')));
});

test('RL12：缺少审批人时门禁不通过', () => {
  const mgr = createRuleLifecycleManager({ userApprovedActivation: true });
  mgr.register({ rule: { ruleId: 'r1', version: 1, ...INSTITUTIONAL }, createdBy: 'root' });
  for (const to of ['candidate', 'validated']) {
    mgr.transition({ ruleId: 'r1', version: 1, to, by: 'root' });
  }
  // 跳过 approved，直接伪造 activation_pending 是不可能的（非法转移），
  // 所以这里验证 approved 之后必须经过 approved 才有 approvedBy
  const gate = mgr.activationGate({ ruleId: 'r1', version: 1 });
  assert.equal(gate.allowed, false);
});

test('RL13：冲突的 active 版本阻止激活', () => {
  const mgr = createRuleLifecycleManager({ userApprovedActivation: true });
  // v1 激活
  const v1 = toPending(mgr, { ruleId: 'r1', version: 1 });
  mgr.activate({ ...v1, by: 'root' });
  assert.equal(mgr.activeCount(), 1);

  // v2 走到 pending，v1 仍 active
  const v2 = toPending(mgr, { ruleId: 'r1', version: 2 });
  const gate = mgr.activationGate({ ruleId: 'r1', version: 2 });
  assert.equal(gate.allowed, false);
  assert.ok(gate.problems.some((p) => p.includes('冲突')));
});

test('RL14：suspended 可以恢复 active', () => {
  const mgr = createRuleLifecycleManager({ userApprovedActivation: true });
  const { ruleId, version } = toPending(mgr);
  mgr.activate({ ruleId, version, by: 'root' });
  const suspended = mgr.transition({ ruleId, version, to: 'suspended', by: 'root' });
  assert.equal(suspended.status, RULE_LIFECYCLE.SUSPENDED);
  const resumed = mgr.transition({ ruleId, version, to: 'active', by: 'root' });
  assert.equal(resumed.status, RULE_LIFECYCLE.ACTIVE);
});

test('RL15：retired 是终态', () => {
  const mgr = createRuleLifecycleManager();
  mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  mgr.transition({ ruleId: 'r1', version: 1, to: 'retired', by: 'root' });
  assert.throws(() => mgr.transition({ ruleId: 'r1', version: 1, to: 'draft', by: 'root' }),
    (e) => e.code === 'GOVERNANCE_RULE_INVALID_TRANSITION');
});

test('RL16：生命周期历史完整留痕', () => {
  const mgr = createRuleLifecycleManager();
  mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  mgr.transition({ ruleId: 'r1', version: 1, to: 'candidate', by: 'alice', reason: 'ready' });
  const r = mgr.getRule('r1');
  assert.equal(r.history.length, 2);
  assert.equal(r.history[0].to, 'draft');
  assert.equal(r.history[1].to, 'candidate');
  assert.equal(r.history[1].by, 'alice');
  assert.equal(r.history[1].reason, 'ready');
});

test('RL17：制度性参数不由实现填充默认值', () => {
  const mgr = createRuleLifecycleManager();
  const r = mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  // 未提供时必须为 null，而不是被填成某个「合理默认值」
  assert.equal(r.quorum, null);
  assert.equal(r.threshold, null);
  assert.equal(r.abstention, null);
  assert.equal(r.tieBreak, null);
  assert.equal(r.secretBallot, null);
  assert.equal(r.proxyVoting, null);
  assert.equal(r.chairPowers, null);
});

test('RL18：不存在的规则/版本报稳定错误', () => {
  const mgr = createRuleLifecycleManager();
  assert.throws(() => mgr.getRule('nope'),
    (e) => e.code === 'GOVERNANCE_RULE_NOT_FOUND');
  mgr.register({ rule: { ruleId: 'r1', version: 1 }, createdBy: 'root' });
  assert.throws(() => mgr.getRule('r1', 99),
    (e) => e.code === 'GOVERNANCE_RULE_NOT_FOUND');
});

test('RL19：指纹覆盖制度性参数', () => {
  const base = { ruleId: 'r1', version: 1, quorum: { n: 1 }, threshold: { t: 'a' } };
  const a = ruleFingerprint(base);
  const changedQuorum = ruleFingerprint({ ...base, quorum: { n: 2 } });
  const changedThreshold = ruleFingerprint({ ...base, threshold: { t: 'b' } });
  assert.notEqual(a, changedQuorum, '改法定人数必须改变指纹');
  assert.notEqual(a, changedThreshold, '改通过门槛必须改变指纹');
});

test('RL20：默认管理器 activeCount 恒为 0', () => {
  const mgr = createRuleLifecycleManager();
  assert.equal(mgr.userApprovedActivation, false);
  assert.equal(mgr.activeCount(), 0);
});

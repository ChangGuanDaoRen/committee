// 治理规则与确定性计票测试（POC-05）。
//
// 这组测试守的是「规则不能是任意表达式」与「票数只由选票决定」两条底线。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateRuleSet, ruleSetFingerprint, isUsableRuleSet,
  GovernanceRuleError, GOVERNANCE_RULE_ERROR,
} from '../../src/governance/policy/governance-rule-schema.mjs';
import {
  CANDIDATE_SIMPLE_MAJORITY_V1, CANDIDATE_SIMPLE_MAJORITY_V1_REF,
} from '../../src/governance/policy/candidate-simple-majority-v1.mjs';
import {
  createGovernanceRuleRegistry, createTestGovernanceRuleRegistry,
} from '../../src/governance/policy/governance-rule-registry.mjs';
import { tallyVote, quorumRequiredFor } from '../../src/governance/policy/tally-engine.mjs';

function baseRule(over = {}) {
  return {
    ruleSetId: 'candidate.test',
    ruleSetVersion: 1,
    status: 'candidate',
    description: '',
    quorumMethod: 'strict-majority-of-electorate',
    tallyMethod: 'simple-majority',
    tieBreaking: 'fail',
    choices: ['for', 'against', 'abstain'],
    allowAbstain: true,
    allowProxyVoting: false,
    allowSecretBallot: false,
    allowVoteChange: false,
    maxVotesPerMembership: 1,
    maxVoteOpeningsPerProposal: 1,
    chairExtraVote: false,
    roleWeightedVoting: false,
    ...over,
  };
}

// ---- RuleSet Schema ----

test('GR1：候选规则合法', () => {
  const r = validateRuleSet(baseRule());
  assert.equal(r.ruleSetId, 'candidate.test');
  assert.deepEqual([...r.choices], ['abstain', 'against', 'for']);
});

test('GR2：active 状态一律拒绝注册', () => {
  assert.throws(() => validateRuleSet(baseRule({ status: 'active' })),
    (e) => e.code === GOVERNANCE_RULE_ERROR.ACTIVE_NOT_ALLOWED);
});

test('GR3：未知字段被拒绝', () => {
  assert.throws(() => validateRuleSet({ ...baseRule(), sneaky: true }),
    (e) => e.code === GOVERNANCE_RULE_ERROR.UNKNOWN_FIELD);
});

test('GR4：本阶段禁用的投票方式全部拒绝', () => {
  for (const [field, label] of [
    ['allowProxyVoting', '代理投票'],
    ['allowSecretBallot', '秘密投票'],
    ['allowVoteChange', '改票'],
    ['chairExtraVote', '主席额外票'],
    ['roleWeightedVoting', '角色加权'],
  ]) {
    assert.throws(() => validateRuleSet(baseRule({ [field]: true })),
      (e) => e.code === GOVERNANCE_RULE_ERROR.INVALID_FIELD, `${label} 应被拒绝`);
  }
});

test('GR5：每人票数与表决次数受限', () => {
  assert.throws(() => validateRuleSet(baseRule({ maxVotesPerMembership: 2 })),
    (e) => e.code === GOVERNANCE_RULE_ERROR.INVALID_FIELD);
  assert.throws(() => validateRuleSet(baseRule({ maxVoteOpeningsPerProposal: 2 })),
    (e) => e.code === GOVERNANCE_RULE_ERROR.INVALID_FIELD);
});

test('GR6：非法枚举与非法 ID 被拒绝', () => {
  assert.throws(() => validateRuleSet(baseRule({ tallyMethod: 'ranked-choice' })));
  assert.throws(() => validateRuleSet(baseRule({ quorumMethod: 'none' })));
  assert.throws(() => validateRuleSet(baseRule({ tieBreaking: 'chair' })));
  assert.throws(() => validateRuleSet(baseRule({ ruleSetId: 'BAD ID!' })),
    (e) => e.code === GOVERNANCE_RULE_ERROR.INVALID_ID);
  assert.throws(() => validateRuleSet(baseRule({ ruleSetVersion: 0 })),
    (e) => e.code === GOVERNANCE_RULE_ERROR.INVALID_VERSION);
});

test('GR7：指纹稳定且不含 description', () => {
  const a = ruleSetFingerprint(validateRuleSet(baseRule()));
  const b = ruleSetFingerprint(validateRuleSet(baseRule()));
  const c = ruleSetFingerprint(validateRuleSet(baseRule({ description: '改了描述' })));
  assert.equal(a, b);
  assert.equal(a, c, 'description 不参与指纹');
  const d = ruleSetFingerprint(validateRuleSet(baseRule({ tieBreaking: 'pass' })));
  assert.notEqual(a, d, '语义变化必须改变指纹');
});

test('GR8：candidate / test_only 可用，active 不可用', () => {
  assert.equal(isUsableRuleSet(validateRuleSet(baseRule())), true);
  assert.equal(isUsableRuleSet(validateRuleSet(baseRule({ status: 'test_only' }))), true);
});

// ---- Registry ----

test('GR9：重复注册被拒绝（不可原地覆盖）', () => {
  const reg = createGovernanceRuleRegistry();
  reg.register(baseRule());
  assert.throws(() => reg.register(baseRule({ description: 'v2 想覆盖' })),
    (e) => e.code === GOVERNANCE_RULE_ERROR.INVALID_VERSION);
});

test('GR10：版本提升可以并存', () => {
  const reg = createGovernanceRuleRegistry();
  reg.register(baseRule());
  reg.register(baseRule({ ruleSetVersion: 2 }));
  assert.equal(reg.list().length, 2);
  assert.ok(reg.get('candidate.test', 1));
  assert.ok(reg.get('candidate.test', 2));
});

test('GR11：指纹不匹配被拒绝', () => {
  const reg = createGovernanceRuleRegistry();
  reg.register(baseRule());
  assert.throws(() => reg.resolveForUse({
    ruleSetId: 'candidate.test', ruleSetVersion: 1, ruleSetFingerprint: 'f'.repeat(64),
  }), (e) => e.code === GOVERNANCE_RULE_ERROR.FINGERPRINT_MISMATCH);
});

test('GR12：不存在的规则被拒绝', () => {
  const reg = createGovernanceRuleRegistry();
  assert.throws(() => reg.resolveForUse({ ruleSetId: 'nope', ruleSetVersion: 1 }),
    (e) => e.code === GOVERNANCE_RULE_ERROR.NOT_FOUND);
});

test('GR13：测试注册表只装候选规则，没有 active', () => {
  const reg = createTestGovernanceRuleRegistry();
  const list = reg.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'candidate');
  assert.equal(list.some((r) => r.status === 'active'), false);
});

test('GR14：候选规则指纹与引用一致', () => {
  const reg = createTestGovernanceRuleRegistry();
  const e = reg.resolveForUse(CANDIDATE_SIMPLE_MAJORITY_V1_REF);
  assert.equal(e.fingerprint, CANDIDATE_SIMPLE_MAJORITY_V1_REF.ruleSetFingerprint);
  assert.equal(e.ruleSet.ruleSetId, CANDIDATE_SIMPLE_MAJORITY_V1.ruleSetId);
});

// ---- 法定人数 ----

test('GQ1：严格过半法定人数边界', () => {
  assert.equal(quorumRequiredFor(0), 1);
  assert.equal(quorumRequiredFor(1), 1);
  assert.equal(quorumRequiredFor(2), 2);
  assert.equal(quorumRequiredFor(3), 2);
  assert.equal(quorumRequiredFor(4), 3);
  assert.equal(quorumRequiredFor(5), 3);
});

test('GQ2：非法输入被拒绝', () => {
  assert.throws(() => quorumRequiredFor(-1));
  assert.throws(() => quorumRequiredFor(1.5));
  assert.throws(() => quorumRequiredFor('3'));
});

// ---- 计票 ----

const R = CANDIDATE_SIMPLE_MAJORITY_V1;

function tally({ eligible, attending, ballots }) {
  return tallyVote({
    ruleSet: R, eligibleMembershipIds: eligible, attendingMembershipIds: attending, ballots,
  });
}

test('GT1：简单多数通过', () => {
  const r = tally({ eligible: ['m1', 'm2', 'm3'], attending: ['m1', 'm2'], ballots: [
    { membershipId: 'm1', choice: 'for' }, { membershipId: 'm2', choice: 'for' },
  ] });
  assert.equal(r.outcome, 'adopted');
  assert.equal(r.forCount, 2);
  assert.equal(r.quorumAchieved, true);
});

test('GT2：平票不通过', () => {
  const r = tally({ eligible: ['m1', 'm2', 'm3'], attending: ['m1', 'm2'], ballots: [
    { membershipId: 'm1', choice: 'for' }, { membershipId: 'm2', choice: 'against' },
  ] });
  assert.equal(r.outcome, 'rejected');
  assert.equal(r.tie, true);
});

test('GT3：不足法定人数为 no_quorum', () => {
  const r = tally({ eligible: ['m1', 'm2', 'm3'], attending: ['m1'], ballots: [
    { membershipId: 'm1', choice: 'for' },
  ] });
  assert.equal(r.outcome, 'no_quorum');
  assert.equal(r.quorumRequired, 2);
});

test('GT4：弃权计入出席与法定人数，不进赞成/反对分母', () => {
  const r = tally({ eligible: ['m1', 'm2', 'm3'], attending: ['m1', 'm2'], ballots: [
    { membershipId: 'm1', choice: 'for' }, { membershipId: 'm2', choice: 'abstain' },
  ] });
  assert.equal(r.outcome, 'adopted', '1 for / 0 against → 通过');
  assert.equal(r.abstainCount, 1);
  assert.equal(r.denominator, 1);
  assert.equal(r.quorumAchieved, true);
});

test('GT5：全部弃权视为不通过', () => {
  const r = tally({ eligible: ['m1', 'm2'], attending: ['m1', 'm2'], ballots: [
    { membershipId: 'm1', choice: 'abstain' }, { membershipId: 'm2', choice: 'abstain' },
  ] });
  assert.equal(r.outcome, 'rejected');
  assert.equal(r.denominator, 0);
});

test('GT6：重复投票被拒绝', () => {
  assert.throws(() => tally({ eligible: ['m1'], attending: ['m1'], ballots: [
    { membershipId: 'm1', choice: 'for' }, { membershipId: 'm1', choice: 'against' },
  ] }), (e) => e.code === 'GOVERNANCE_TALLY_DUPLICATE_BALLOT');
});

test('GT7：非出席者投票被拒绝', () => {
  assert.throws(() => tally({ eligible: ['m1', 'm2'], attending: ['m1'], ballots: [
    { membershipId: 'm2', choice: 'for' },
  ] }), (e) => e.code === 'GOVERNANCE_TALLY_NON_ATTENDING_VOTER');
});

test('GT8：非选举人投票被拒绝', () => {
  assert.throws(() => tally({ eligible: ['m1'], attending: ['m1', 'm9'], ballots: [
    { membershipId: 'm9', choice: 'for' },
  ] }), (e) => e.code === 'GOVERNANCE_TALLY_INELIGIBLE_VOTER');
});

test('GT9：非法选项被拒绝', () => {
  assert.throws(() => tally({ eligible: ['m1'], attending: ['m1'], ballots: [
    { membershipId: 'm1', choice: 'maybe' },
  ] }), (e) => e.code === 'GOVERNANCE_TALLY_INVALID_CHOICE');
});

test('GT10：计票与选票顺序无关（确定性）', () => {
  const ballots = [
    { membershipId: 'm1', choice: 'for' },
    { membershipId: 'm2', choice: 'against' },
    { membershipId: 'm3', choice: 'for' },
  ];
  const a = tally({ eligible: ['m1', 'm2', 'm3'], attending: ['m1', 'm2', 'm3'], ballots });
  const b = tally({
    eligible: ['m3', 'm1', 'm2'], attending: ['m2', 'm3', 'm1'], ballots: [...ballots].reverse(),
  });
  assert.deepEqual(
    { o: a.outcome, f: a.forCount, ag: a.againstCount, ab: a.abstainCount, q: a.quorumRequired },
    { o: b.outcome, f: b.forCount, ag: b.againstCount, ab: b.abstainCount, q: b.quorumRequired },
  );
});

test('GT11：未知计票方式被拒绝', () => {
  const bad = { ...R, tallyMethod: 'ranked' };
  assert.throws(() => tallyVote({
    ruleSet: bad, eligibleMembershipIds: ['m1'], attendingMembershipIds: ['m1'], ballots: [],
  }), (e) => e.code === 'GOVERNANCE_TALLY_UNKNOWN_METHOD');
});

test('GT12：不接受调用方传入票数（签名只接受选票）', () => {
  // 传一个伪造的 forCount，结果必须仍由 ballots 决定
  const r = tallyVote({
    ruleSet: R,
    eligibleMembershipIds: ['m1', 'm2'],
    attendingMembershipIds: ['m1', 'm2'],
    ballots: [{ membershipId: 'm1', choice: 'against' }, { membershipId: 'm2', choice: 'against' }],
    forCount: 999, againstCount: 0, outcome: 'adopted',
  });
  assert.equal(r.forCount, 0);
  assert.equal(r.againstCount, 2);
  assert.equal(r.outcome, 'rejected');
});

test('GT13：GovernanceRuleError 是稳定类型', () => {
  try {
    validateRuleSet(baseRule({ status: 'active' }));
    assert.fail('应抛错');
  } catch (e) {
    assert.ok(e instanceof GovernanceRuleError);
    assert.equal(e.code, GOVERNANCE_RULE_ERROR.ACTIVE_NOT_ALLOWED);
  }
});

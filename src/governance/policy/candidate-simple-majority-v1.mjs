// 候选规则 candidate.simple-majority.v1（POC-05）。
//
// **这不是正式制度。** 它只是一个用于测试与演示的候选规则。
// 正式法定人数、通过门槛、弃权处理、平票规则等都必须由用户批准后才能生效。
//
// 规则内容：
//   投票权    每个有效 Membership 一票
//   资格      MeetingOpened 时冻结的有效成员名单
//   出席      必须有显式 AttendanceRecorded
//   法定人数  出席人数严格超过冻结成员总数的一半
//   选项      for / against / abstain
//   通过      for / (for + against) > 50%
//   平票      不通过
//   弃权      计入出席与法定人数，不计入赞成/反对分母
//   代理/秘密/改票/加权/主席额外票  全部不支持

import { validateRuleSet, ruleSetFingerprint } from './governance-rule-schema.mjs';

export const CANDIDATE_SIMPLE_MAJORITY_ID = 'candidate.simple-majority';
export const CANDIDATE_SIMPLE_MAJORITY_VERSION = 1;

const RAW = {
  ruleSetId: CANDIDATE_SIMPLE_MAJORITY_ID,
  ruleSetVersion: CANDIDATE_SIMPLE_MAJORITY_VERSION,
  status: 'candidate',
  description: '候选规则：严格过半法定人数 + 简单多数通过。仅供 test_only 使用，不是正式制度。',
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
};

/** 规范化后的候选规则对象（frozen）。 */
export const CANDIDATE_SIMPLE_MAJORITY_V1 = validateRuleSet(RAW);

/** 该规则的稳定指纹。 */
export const CANDIDATE_SIMPLE_MAJORITY_V1_FINGERPRINT = ruleSetFingerprint(CANDIDATE_SIMPLE_MAJORITY_V1);

/** 便捷引用：规则标识三元组。 */
export const CANDIDATE_SIMPLE_MAJORITY_V1_REF = Object.freeze({
  ruleSetId: CANDIDATE_SIMPLE_MAJORITY_V1.ruleSetId,
  ruleSetVersion: CANDIDATE_SIMPLE_MAJORITY_V1.ruleSetVersion,
  ruleSetFingerprint: CANDIDATE_SIMPLE_MAJORITY_V1_FINGERPRINT,
});

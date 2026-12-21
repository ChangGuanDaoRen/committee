// Governance RuleSet Schema（POC-05）。
//
// 为什么规则必须是「受控数据结构」而不是表达式：
// - 权限与计票规则若允许任意 JS/Rego/CEL 表达式，就把「谁赢」变成「谁能写对表达式」。
// - 规则必须可枚举、可版本化、可指纹化、可审计。
//
// 三态规则状态：
//   candidate  —— 可用于 test_only 的实验规则
//   test_only  —— 同上，语义更明确
//   active     —— 正式生效（本阶段**不允许**任何规则处于该状态）
//
// 本阶段只实现 candidate / test_only；active 需要用户批准，工程实现者不得自行激活。

import crypto from 'node:crypto';
import { canonicalJson } from '../../persistence/canonical-json.mjs';

/** 规则状态枚举。 */
export const RULESET_STATUSES = Object.freeze(['candidate', 'test_only', 'active']);

/** 本阶段允许被使用的状态（active 一律拒绝）。 */
export const USABLE_RULESET_STATUSES = Object.freeze(['candidate', 'test_only']);

/** 表决选项。 */
export const VOTE_CHOICES = Object.freeze(['for', 'against', 'abstain']);

/** 本阶段支持的计票方式（固定枚举，不接受任意表达式）。 */
export const TALLY_METHODS = Object.freeze(['simple-majority']);

/** 本阶段支持的法定人数方式。 */
export const QUORUM_METHODS = Object.freeze(['strict-majority-of-electorate']);

/** 平票处理方式。 */
export const TIE_BREAKINGS = Object.freeze(['fail', 'pass']);

const RULESET_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{2,63}$/;

export class GovernanceRuleError extends Error {
  constructor(message, { code = 'GOVERNANCE_RULE_INVALID', details = null } = {}) {
    super(message);
    this.name = 'GovernanceRuleError';
    this.code = code;
    this.details = details;
  }
}

export const GOVERNANCE_RULE_ERROR = Object.freeze({
  INVALID_ID: 'GOVERNANCE_RULE_INVALID_ID',
  INVALID_VERSION: 'GOVERNANCE_RULE_INVALID_VERSION',
  INVALID_STATUS: 'GOVERNANCE_RULE_INVALID_STATUS',
  UNSUPPORTED_STATUS: 'GOVERNANCE_RULE_UNSUPPORTED_STATUS',
  INVALID_FIELD: 'GOVERNANCE_RULE_INVALID_FIELD',
  UNKNOWN_FIELD: 'GOVERNANCE_RULE_UNKNOWN_FIELD',
  FINGERPRINT_MISMATCH: 'GOVERNANCE_RULE_FINGERPRINT_MISMATCH',
  NOT_FOUND: 'GOVERNANCE_RULE_NOT_FOUND',
  ACTIVE_NOT_ALLOWED: 'GOVERNANCE_RULE_ACTIVE_NOT_ALLOWED',
});

function requireEnum(value, allowed, field) {
  if (!allowed.includes(value)) {
    throw new GovernanceRuleError(
      `${field} 必须是 ${allowed.join(' / ')} 之一，收到 ${JSON.stringify(value)}`,
      { code: GOVERNANCE_RULE_ERROR.INVALID_FIELD, details: { field, value, allowed } },
    );
  }
  return value;
}

function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new GovernanceRuleError(`${field} 必须是布尔值`, {
      code: GOVERNANCE_RULE_ERROR.INVALID_FIELD, details: { field, value },
    });
  }
  return value;
}

/**
 * 校验并规范化一个 RuleSet 定义。
 *
 * 严格拒绝未知字段：规则对象就是合同，多一个字段都可能是绕过点。
 */
export function validateRuleSet(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GovernanceRuleError('RuleSet 必须是对象', { code: GOVERNANCE_RULE_ERROR.INVALID_FIELD });
  }

  const knownFields = new Set([
    'ruleSetId', 'ruleSetVersion', 'status', 'description',
    'quorumMethod', 'tallyMethod', 'tieBreaking',
    'choices', 'allowAbstain', 'allowProxyVoting', 'allowSecretBallot',
    'allowVoteChange', 'maxVotesPerMembership', 'maxVoteOpeningsPerProposal',
    'chairExtraVote', 'roleWeightedVoting',
  ]);
  for (const key of Object.keys(raw)) {
    if (!knownFields.has(key)) {
      throw new GovernanceRuleError(`RuleSet 含未知字段：${key}`, {
        code: GOVERNANCE_RULE_ERROR.UNKNOWN_FIELD, details: { field: key },
      });
    }
  }

  if (typeof raw.ruleSetId !== 'string' || !RULESET_ID_PATTERN.test(raw.ruleSetId)) {
    throw new GovernanceRuleError(
      `ruleSetId 必须匹配 ${RULESET_ID_PATTERN}，收到 ${JSON.stringify(raw.ruleSetId)}`,
      { code: GOVERNANCE_RULE_ERROR.INVALID_ID, details: { ruleSetId: raw.ruleSetId } },
    );
  }
  if (!Number.isInteger(raw.ruleSetVersion) || raw.ruleSetVersion < 1) {
    throw new GovernanceRuleError('ruleSetVersion 必须是正整数', {
      code: GOVERNANCE_RULE_ERROR.INVALID_VERSION, details: { ruleSetVersion: raw.ruleSetVersion },
    });
  }
  requireEnum(raw.status, RULESET_STATUSES, 'status');

  // 本阶段硬约束：不允许任何规则处于 active
  if (raw.status === 'active') {
    throw new GovernanceRuleError(
      '本阶段不允许注册 active 状态的治理规则：正式制度必须由用户批准，工程实现者不得自行激活',
      { code: GOVERNANCE_RULE_ERROR.ACTIVE_NOT_ALLOWED, details: { ruleSetId: raw.ruleSetId } },
    );
  }

  const choices = Array.isArray(raw.choices) ? [...raw.choices] : null;
  if (!choices || choices.length === 0) {
    throw new GovernanceRuleError('choices 必须是非空数组', {
      code: GOVERNANCE_RULE_ERROR.INVALID_FIELD, details: { field: 'choices' },
    });
  }
  for (const c of choices) requireEnum(c, VOTE_CHOICES, 'choices[]');
  if (new Set(choices).size !== choices.length) {
    throw new GovernanceRuleError('choices 不得重复', { code: GOVERNANCE_RULE_ERROR.INVALID_FIELD });
  }

  const normalized = {
    ruleSetId: raw.ruleSetId,
    ruleSetVersion: raw.ruleSetVersion,
    status: raw.status,
    description: typeof raw.description === 'string' ? raw.description : '',
    quorumMethod: requireEnum(raw.quorumMethod, QUORUM_METHODS, 'quorumMethod'),
    tallyMethod: requireEnum(raw.tallyMethod, TALLY_METHODS, 'tallyMethod'),
    tieBreaking: requireEnum(raw.tieBreaking, TIE_BREAKINGS, 'tieBreaking'),
    choices: Object.freeze([...choices].sort()),
    allowAbstain: requireBoolean(raw.allowAbstain, 'allowAbstain'),
    allowProxyVoting: requireBoolean(raw.allowProxyVoting, 'allowProxyVoting'),
    allowSecretBallot: requireBoolean(raw.allowSecretBallot, 'allowSecretBallot'),
    allowVoteChange: requireBoolean(raw.allowVoteChange, 'allowVoteChange'),
    maxVotesPerMembership: raw.maxVotesPerMembership,
    maxVoteOpeningsPerProposal: raw.maxVoteOpeningsPerProposal,
    chairExtraVote: requireBoolean(raw.chairExtraVote, 'chairExtraVote'),
    roleWeightedVoting: requireBoolean(raw.roleWeightedVoting, 'roleWeightedVoting'),
  };

  // 本阶段硬约束：这些能力全部禁用
  const forbidden = [
    ['allowProxyVoting', '代理投票'],
    ['allowSecretBallot', '秘密投票'],
    ['allowVoteChange', '改票'],
    ['chairExtraVote', '主席额外票'],
    ['roleWeightedVoting', '角色加权投票'],
  ];
  for (const [field, label] of forbidden) {
    if (normalized[field] !== false) {
      throw new GovernanceRuleError(
        `本阶段不支持${label}（${field} 必须为 false）`,
        { code: GOVERNANCE_RULE_ERROR.INVALID_FIELD, details: { field } },
      );
    }
  }
  if (normalized.maxVotesPerMembership !== 1) {
    throw new GovernanceRuleError('本阶段每个 Membership 每轮只能投 1 票', {
      code: GOVERNANCE_RULE_ERROR.INVALID_FIELD, details: { field: 'maxVotesPerMembership' },
    });
  }
  if (normalized.maxVoteOpeningsPerProposal !== 1) {
    throw new GovernanceRuleError('本阶段一个 Proposal 最多开启 1 次表决', {
      code: GOVERNANCE_RULE_ERROR.INVALID_FIELD, details: { field: 'maxVoteOpeningsPerProposal' },
    });
  }

  return Object.freeze(normalized);
}

/**
 * 计算 RuleSet 的稳定内容指纹。
 *
 * 只覆盖「决定计票语义」的字段，不含 description（描述变化不应改变规则身份）。
 */
export function ruleSetFingerprint(ruleSet) {
  const material = {
    ruleSetId: ruleSet.ruleSetId,
    ruleSetVersion: ruleSet.ruleSetVersion,
    quorumMethod: ruleSet.quorumMethod,
    tallyMethod: ruleSet.tallyMethod,
    tieBreaking: ruleSet.tieBreaking,
    choices: [...ruleSet.choices].sort(),
    allowAbstain: ruleSet.allowAbstain,
    allowProxyVoting: ruleSet.allowProxyVoting,
    allowSecretBallot: ruleSet.allowSecretBallot,
    allowVoteChange: ruleSet.allowVoteChange,
    maxVotesPerMembership: ruleSet.maxVotesPerMembership,
    maxVoteOpeningsPerProposal: ruleSet.maxVoteOpeningsPerProposal,
    chairExtraVote: ruleSet.chairExtraVote,
    roleWeightedVoting: ruleSet.roleWeightedVoting,
  };
  return crypto.createHash('sha256').update(canonicalJson(material)).digest('hex');
}

/** 判断规则是否可用于本阶段（非 active）。 */
export function isUsableRuleSet(ruleSet) {
  return USABLE_RULESET_STATUSES.includes(ruleSet?.status);
}

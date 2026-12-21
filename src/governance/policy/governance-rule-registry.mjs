// 只读 Rule Registry（POC-05）。
//
// 为什么是「只读」：
// - 规则注册属于系统配置，普通 Mandate 不能获得。
// - 注册后不可原地修改；要改就提升版本，产生新的 ruleSetId@version。
// - Registry 不接受任意代码、不接受动态 import。
//
// 本阶段只允许 candidate / test_only 状态；active 一律拒绝。

import {
  validateRuleSet, ruleSetFingerprint, isUsableRuleSet,
  GovernanceRuleError, GOVERNANCE_RULE_ERROR,
} from './governance-rule-schema.mjs';
import { CANDIDATE_SIMPLE_MAJORITY_V1 } from './candidate-simple-majority-v1.mjs';

function keyOf(ruleSetId, ruleSetVersion) {
  return `${ruleSetId}@${ruleSetVersion}`;
}

/**
 * 创建 Rule Registry。
 *
 * @param {object} [options]
 * @param {boolean} [options.allowActive=false] 是否允许 active 规则（本阶段必须 false）
 */
export function createGovernanceRuleRegistry({ allowActive = false } = {}) {
  /** key → { ruleSet, fingerprint } */
  const rules = new Map();

  function register(rawRuleSet) {
    const ruleSet = validateRuleSet(rawRuleSet);
    if (!allowActive && ruleSet.status === 'active') {
      throw new GovernanceRuleError(
        '本实例不允许注册 active 规则',
        { code: GOVERNANCE_RULE_ERROR.ACTIVE_NOT_ALLOWED },
      );
    }
    const key = keyOf(ruleSet.ruleSetId, ruleSet.ruleSetVersion);
    if (rules.has(key)) {
      throw new GovernanceRuleError(
        `规则已存在，不能原地覆盖：${key}（如需变更请提升版本）`,
        { code: GOVERNANCE_RULE_ERROR.INVALID_VERSION, details: { key } },
      );
    }
    const entry = Object.freeze({
      ruleSet,
      fingerprint: ruleSetFingerprint(ruleSet),
    });
    rules.set(key, entry);
    return entry;
  }

  /** 按 ID + 版本取规则。 */
  function get(ruleSetId, ruleSetVersion) {
    return rules.get(keyOf(ruleSetId, ruleSetVersion)) ?? null;
  }

  /**
   * 取「可用于本次会议」的规则，并校验指纹一致。
   *
   * 会议创建时记录了 fingerprint，重建历史时必须用它核对，
   * 不能依赖「当前默认规则」。
   */
  function resolveForUse({ ruleSetId, ruleSetVersion, ruleSetFingerprint: expectedFingerprint }) {
    const entry = get(ruleSetId, ruleSetVersion);
    if (!entry) {
      throw new GovernanceRuleError(
        `规则不存在：${keyOf(ruleSetId, ruleSetVersion)}`,
        { code: GOVERNANCE_RULE_ERROR.NOT_FOUND, details: { ruleSetId, ruleSetVersion } },
      );
    }
    if (!isUsableRuleSet(entry.ruleSet)) {
      throw new GovernanceRuleError(
        `规则状态不可用于本阶段：${entry.ruleSet.status}`,
        { code: GOVERNANCE_RULE_ERROR.UNSUPPORTED_STATUS, details: { status: entry.ruleSet.status } },
      );
    }
    if (expectedFingerprint && expectedFingerprint !== entry.fingerprint) {
      throw new GovernanceRuleError(
        `规则指纹不匹配：期望 ${expectedFingerprint.slice(0, 12)}，实际 ${entry.fingerprint.slice(0, 12)}`,
        { code: GOVERNANCE_RULE_ERROR.FINGERPRINT_MISMATCH, details: { ruleSetId, ruleSetVersion } },
      );
    }
    return entry;
  }

  function list() {
    return [...rules.values()].map((e) => ({
      ruleSetId: e.ruleSet.ruleSetId,
      ruleSetVersion: e.ruleSet.ruleSetVersion,
      status: e.ruleSet.status,
      fingerprint: e.fingerprint,
    }));
  }

  return Object.freeze({ register, get, resolveForUse, list });
}

/**
 * 创建一个预装候选规则的 Registry（仅供 test_only）。
 *
 * 注意：这里只装 candidate 规则，**没有任何 active 规则**。
 */
export function createTestGovernanceRuleRegistry() {
  const registry = createGovernanceRuleRegistry({ allowActive: false });
  registry.register(CANDIDATE_SIMPLE_MAJORITY_V1);
  return registry;
}

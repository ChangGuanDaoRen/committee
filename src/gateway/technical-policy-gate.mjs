// 技术工具门禁（POC-03）。
//
// 与组织门禁完全独立：组织门禁问「这个人有没有被授权做这件事」，
// 技术门禁问「这个工具、这组参数、这个资源在当前技术策略下能不能执行」。
// 两者都必须 allow 才可能执行；任一侧 deny 都不执行。

import { authError, AUTH_ERROR } from '../authorization/errors.mjs';

export const TECHNICAL_POLICY_VERSION = 'poc-03-technical-policy-v1';

/** 本阶段允许的工具 ID 白名单（与注册表双重校验）。 */
const ALLOWED_TOOL_IDS = new Set(['demo.read', 'demo.write', 'demo.process']);

/** 风险等级到「是否需要审批」的固定规则。 */
export const APPROVAL_RULE = Object.freeze({
  low: 'not_required',
  medium: 'required',
  high: 'required',
});

/**
 * 评估技术门禁。
 *
 * @param {object} input
 * @param {object} input.registry 工具注册表
 * @param {string} input.toolId
 * @param {string} [input.toolVersion]
 * @param {object} input.args
 * @param {object} [input.resource]
 * @param {string} input.action
 * @param {string} [input.riskLevel] 调用方声明的风险（必须与注册表一致，不得降级）
 * @param {number} [input.timeoutMs]
 * @returns {{outcome, reasonCodes, tool, approval}}
 */
export function evaluateTechnicalPolicy({
  registry, toolId, toolVersion, args, resource, action, riskLevel, timeoutMs,
}) {
  const deny = (codes, details) => ({
    outcome: 'deny',
    reasonCodes: [...codes],
    tool: null,
    approval: null,
    policyVersion: TECHNICAL_POLICY_VERSION,
    details: details ?? null,
  });

  try {
    // 1) 本阶段允许的工具白名单
    if (!ALLOWED_TOOL_IDS.has(toolId)) {
      return deny([AUTH_ERROR.UNKNOWN_TOOL], { note: '不在本阶段允许的工具白名单内' });
    }

    // 2) 注册表校验：存在、启用、版本、参数、资源标识
    const validation = registry.validateInvocation({ toolId, toolVersion, args, resource });
    if (!validation.ok) {
      return deny([validation.code ?? AUTH_ERROR.POLICY_DENIED], { reason: validation.reason });
    }
    const tool = validation.tool;

    // 3) action 必须与工具声明一致
    if (tool.action !== action) {
      return deny([AUTH_ERROR.POLICY_DENIED], {
        note: `工具声明的 action 是 ${tool.action}，请求是 ${action}`,
      });
    }

    // 4) 风险等级不得降级：调用方声明若低于注册表，直接拒绝
    if (riskLevel !== undefined && riskLevel !== null) {
      const order = { low: 1, medium: 2, high: 3 };
      if ((order[riskLevel] ?? 0) < (order[tool.riskLevel] ?? 99)) {
        return deny([AUTH_ERROR.POLICY_DENIED], {
          note: `风险等级被降级：注册表 ${tool.riskLevel}，请求 ${riskLevel}`,
        });
      }
    }

    // 5) 超时上限
    if (timeoutMs !== undefined && timeoutMs !== null) {
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        return deny([AUTH_ERROR.POLICY_DENIED], { note: 'timeoutMs 必须是正整数' });
      }
      if (timeoutMs > 30000) {
        return deny([AUTH_ERROR.POLICY_DENIED], { note: 'timeoutMs 超过本阶段上限 30000' });
      }
    }

    // 6) 本阶段禁止网络与真实副作用：注册表里的模拟工具已保证，这里再断言一次
    if (tool.handler === undefined) {
      return deny([AUTH_ERROR.POLICY_DENIED], { note: '工具缺少可执行实现' });
    }

    const approval = APPROVAL_RULE[tool.riskLevel];
    if (!approval) {
      // 未知风险等级：拒绝，不默认放行
      return deny([AUTH_ERROR.POLICY_DENIED], { note: `未知风险等级：${tool.riskLevel}` });
    }

    return {
      outcome: 'allow',
      reasonCodes: ['ALLOW_TECHNICAL'],
      tool: { toolId: tool.toolId, version: tool.version, riskLevel: tool.riskLevel, action: tool.action },
      approval,
      policyVersion: TECHNICAL_POLICY_VERSION,
      details: null,
    };
  } catch (error) {
    // 技术评估异常同样不 fail-open
    return deny([AUTH_ERROR.POLICY_EVALUATION_FAILED], { message: String(error?.message ?? error) });
  }
}

/** 断言技术门禁通过，否则抛错（供 Gateway 使用）。 */
export function assertTechnicalAllow(decision) {
  if (!decision || decision.outcome !== 'allow') {
    throw authError(
      AUTH_ERROR.POLICY_DENIED,
      `技术门禁拒绝：${(decision?.reasonCodes ?? []).join(', ')}`,
      { decision },
    );
  }
  return decision;
}

// Runtime Policy Gate（POC-04）。
//
// 与 Organization Policy Gate 是 AND 关系：
//   organizationDecision.outcome === 'allow' && runtimeDecision.outcome === 'allow'
//
// 为什么两套门禁独立：
// - 组织门禁回答「这个主体有没有权力启动执行」。
// - Runtime 门禁回答「这个执行引擎能不能安全承担这次运行」。
// - 两者任意一侧拒绝都不得启动；一侧放行不能替代另一侧。

import { RuntimeError, RUNTIME_ERROR } from './contracts.mjs';
import { hasCapability } from './capability-manifest.mjs';

export const RUNTIME_POLICY_VERSION = 'poc-04-runtime-policy-v1';

/** Runtime 门禁拒绝原因码。 */
export const RUNTIME_POLICY_REASONS = Object.freeze({
  ADAPTER_MISSING: 'RUNTIME_POLICY_ADAPTER_MISSING',
  ADAPTER_DISABLED: 'RUNTIME_POLICY_ADAPTER_DISABLED',
  ADAPTER_UNTRUSTED: 'RUNTIME_POLICY_ADAPTER_UNTRUSTED',
  MODE_NOT_ALLOWED: 'RUNTIME_POLICY_MODE_NOT_ALLOWED',
  CAPABILITY_MISSING: 'RUNTIME_POLICY_CAPABILITY_MISSING',
  GATEWAY_ONLY_REQUIRED: 'RUNTIME_POLICY_GATEWAY_ONLY_REQUIRED',
  RISK_EXCEEDED: 'RUNTIME_POLICY_RISK_EXCEEDED',
  ACTION_NOT_ALLOWED: 'RUNTIME_POLICY_ACTION_NOT_ALLOWED',
  ADAPTER_TEST_ONLY: 'RUNTIME_POLICY_ADAPTER_TEST_ONLY',
  EVALUATION_FAILED: 'RUNTIME_POLICY_EVALUATION_FAILED',
});

/** 本次运行允许的最大风险（本阶段硬上限）。 */
const MAX_RUN_RISK = 'medium';

const RISK_RANK = Object.freeze({ low: 1, medium: 2, high: 3 });

function riskRank(level) {
  return RISK_RANK[level] ?? null;
}

/**
 * 评估一次 Runtime 启动请求。
 *
 * 纯函数：不读数据库、不修改状态、不调用 Adapter 方法（identity 由调用方预先解析好传入）。
 *
 * @param {object} input
 * @param {object} input.mode Committee 模式（production_locked / test_only）
 * @param {object} input.adapterRecord Registry 中的记录（含 manifest/enabled/testOnly）
 * @param {object} input.attested Adapter 自报身份（已核验过一致性）
 * @param {string} input.action runtime 动作（如 runtime.run.start）
 * @param {string} [input.riskLevel='low']
 * @param {boolean} [input.requireGatewayProxy=true]
 * @param {string} [input.now]
 */
export function evaluateRuntimePolicy({
  mode,
  adapterRecord = null,
  attested = null,
  action = 'runtime.run.start',
  riskLevel = 'low',
  requireGatewayProxy = true,
  now = null,
} = {}) {
  const reasonCodes = [];
  const deny = () => ({
    outcome: 'deny',
    reasonCodes,
    action,
    adapterId: adapterRecord?.adapterId ?? null,
    policyVersion: RUNTIME_POLICY_VERSION,
    evaluatedAt: now ?? new Date().toISOString(),
  });

  try {
    // 1) 只接受 runtime.* 动作
    if (typeof action !== 'string' || !action.startsWith('runtime.')) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.ACTION_NOT_ALLOWED);
      return deny();
    }

    // 2) Adapter 必须存在
    if (!adapterRecord) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.ADAPTER_MISSING);
      return deny();
    }

    // 3) Adapter 必须启用
    if (adapterRecord.enabled === false) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.ADAPTER_DISABLED);
      return deny();
    }

    // 4) 身份必须已核验
    if (!attested || attested.adapterId !== adapterRecord.adapterId) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.ADAPTER_UNTRUSTED);
      return deny();
    }

    // 5) 模式：production_locked 不接受 testOnly adapter
    if (mode !== 'test_only' && adapterRecord.testOnly === true) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.ADAPTER_TEST_ONLY);
      return deny();
    }

    // 6) Manifest 必须声明 gatewayProxyOnly
    if (requireGatewayProxy && adapterRecord.manifest?.capabilities?.gatewayProxyOnly !== true) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.GATEWAY_ONLY_REQUIRED);
      return deny();
    }

    // 7) 原生能力必须为 false（不信任 Adapter 自述，直接看 manifest 硬约束）
    const caps = adapterRecord.manifest?.capabilities ?? {};
    for (const forbidden of ['nativeTools', 'directFileAccessTools', 'directProcessExecution', 'mcpTools', 'networkTools']) {
      if (caps[forbidden] === true) {
        reasonCodes.push(RUNTIME_POLICY_REASONS.GATEWAY_ONLY_REQUIRED);
        return deny();
      }
    }

    // 8) 启动 Run 必须有 textGeneration；查询类动作不需要
    if (action === 'runtime.run.start' && !hasCapability(adapterRecord.manifest, 'textGeneration')) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.CAPABILITY_MISSING);
      return deny();
    }

    // 9) 风险上限
    const runRank = riskRank(riskLevel);
    const maxRank = riskRank(MAX_RUN_RISK);
    if (runRank === null) {
      // 未知风险等级 → 拒绝（fail-closed）
      reasonCodes.push(RUNTIME_POLICY_REASONS.RISK_EXCEEDED);
      return deny();
    }
    if (runRank > maxRank) {
      reasonCodes.push(RUNTIME_POLICY_REASONS.RISK_EXCEEDED);
      return deny();
    }

    return {
      outcome: 'allow',
      reasonCodes: [],
      action,
      adapterId: adapterRecord.adapterId,
      policyVersion: RUNTIME_POLICY_VERSION,
      evaluatedAt: now ?? new Date().toISOString(),
    };
  } catch (error) {
    // 评估异常绝不 fail-open
    return {
      outcome: 'deny',
      reasonCodes: [RUNTIME_POLICY_REASONS.EVALUATION_FAILED],
      action,
      adapterId: adapterRecord?.adapterId ?? null,
      policyVersion: RUNTIME_POLICY_VERSION,
      evaluatedAt: now ?? new Date().toISOString(),
      error: String(error?.message ?? error),
    };
  }
}

/** 断言 Runtime 门禁通过，否则抛错。 */
export function assertRuntimeAllowed(decision) {
  if (decision?.outcome !== 'allow') {
    throw new RuntimeError(
      `Runtime 门禁拒绝：${decision?.action}（${(decision?.reasonCodes ?? []).join(',')}）`,
      { code: RUNTIME_ERROR.POLICY_DENIED, details: decision },
    );
  }
  return decision;
}

export { MAX_RUN_RISK };

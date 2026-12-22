// Runtime Adapter 合同（POC-04）。
//
// 设计原则：
// - Adapter 是「执行引擎接入边界」，不是组织权力来源。
// - Adapter 参数里不能出现 Org Store、数据库对象、Root 凭据、原始 Mandate 写对象。
// - Adapter 可以声明不支持某能力，但不能伪造支持。
// - 所有方法失败都必须给出稳定错误码。

export const RUNTIME_PROTOCOL_VERSION = 1;

/** Adapter 必须实现的方法。 */
export const REQUIRED_ADAPTER_METHODS = Object.freeze([
  'describeCapabilities',
  'attestIdentity',
  'prepare',
  'startRun',
  'cancelRun',
  'getResult',
  'inspectRun',
  'streamEvents',
  'collectArtifacts',
  'estimateCost',
  'close',
]);

/** 可选方法：声明不支持时应返回 RUNTIME_CAPABILITY_UNSUPPORTED。 */
export const OPTIONAL_ADAPTER_METHODS = Object.freeze(['resumeRun']);

/** Runtime 稳定错误码。 */
export const RUNTIME_ERROR = Object.freeze({
  ADAPTER_NOT_FOUND: 'RUNTIME_ADAPTER_NOT_FOUND',
  ADAPTER_DISABLED: 'RUNTIME_ADAPTER_DISABLED',
  ADAPTER_IDENTITY_UNTRUSTED: 'RUNTIME_ADAPTER_IDENTITY_UNTRUSTED',
  MANIFEST_INVALID: 'RUNTIME_MANIFEST_INVALID',
  CAPABILITY_UNSUPPORTED: 'RUNTIME_CAPABILITY_UNSUPPORTED',
  CONTRACT_VIOLATION: 'RUNTIME_CONTRACT_VIOLATION',
  PREPARE_FAILED: 'RUNTIME_PREPARE_FAILED',
  START_FAILED: 'RUNTIME_START_FAILED',
  CANCEL_UNCONFIRMED: 'RUNTIME_CANCEL_UNCONFIRMED',
  RUN_NOT_FOUND: 'RUNTIME_RUN_NOT_FOUND',
  SANDBOX_UNAVAILABLE: 'RUNTIME_SANDBOX_UNAVAILABLE',
  SANDBOX_POLICY_VIOLATION: 'RUNTIME_SANDBOX_POLICY_VIOLATION',
  RUN_STATE_CONFLICT: 'RUNTIME_RUN_STATE_CONFLICT',
  POLICY_DENIED: 'RUNTIME_POLICY_DENIED',
  GATEWAY_ONLY_VIOLATION: 'RUNTIME_GATEWAY_ONLY_VIOLATION',
  PROOF_INVALID: 'RUNTIME_PROOF_INVALID',
  BRIDGE_PROTOCOL_ERROR: 'RUNTIME_BRIDGE_PROTOCOL_ERROR',
  BRIDGE_TIMEOUT: 'RUNTIME_BRIDGE_TIMEOUT',
  WORKER_CRASHED: 'RUNTIME_WORKER_CRASHED',
  OUTCOME_UNKNOWN: 'RUNTIME_OUTCOME_UNKNOWN',
  UNSUPPORTED_ACTION: 'RUNTIME_UNSUPPORTED_ACTION',
});

export class RuntimeError extends Error {
  constructor(message, { code = RUNTIME_ERROR.CONTRACT_VIOLATION, details = null, cause = null } = {}) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

/**
 * 校验 Adapter 实例是否符合合同。
 *
 * 返回缺失/非法的方法列表，不抛错（由 Registry 决定如何处置）。
 */
export function validateAdapterContract(adapter) {
  const problems = [];
  if (!adapter || typeof adapter !== 'object') {
    return { ok: false, problems: ['Adapter 必须是对象'] };
  }
  for (const method of REQUIRED_ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') problems.push(`缺少方法 ${method}`);
  }
  // 可选方法若存在必须是函数
  for (const method of OPTIONAL_ADAPTER_METHODS) {
    if (adapter[method] !== undefined && typeof adapter[method] !== 'function') {
      problems.push(`可选方法 ${method} 存在但不是函数`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 断言 Adapter 不会拿到不该拿的东西。
 *
 * 这是对「参数边界」的运行时检查：即使调用方写错，也不该把数据库对象
 * 或凭据塞进 Adapter 参数。
 */
const FORBIDDEN_INVOCATION_KEYS = Object.freeze([
  'store', 'db', 'database', 'orgStore', 'org', 'journal', 'runStore',
  'apiKey', 'apiKeyPlain', 'privateKey', 'rootKey', 'rootCredential',
  'mandateService', 'authorizationService',
]);

export function assertCleanInvocationContext(context) {
  if (!context || typeof context !== 'object') {
    throw new RuntimeError('InvocationContext 必须是对象', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  }
  for (const key of FORBIDDEN_INVOCATION_KEYS) {
    if (key in context) {
      throw new RuntimeError(
        `InvocationContext 不得包含 ${key}：Adapter 不应接触底层事实域或凭据`,
        { code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: { key } },
      );
    }
  }
  return true;
}

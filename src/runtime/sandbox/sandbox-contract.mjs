// Sandbox 合同（POC-07）。
//
// 明确边界：`child_process.spawn()` **不是**安全沙箱。
// 只有真正的 OS 级隔离（容器 / 独立用户 / 命名空间）才算。
//
// 合同要求每个 Provider 都能被**运行时验证**，而不是只自报能力。

import { sandboxError, SANDBOX_ERROR } from './sandbox-errors.mjs';

/** Provider 必须实现的方法。 */
export const REQUIRED_PROVIDER_METHODS = Object.freeze([
  'describeCapabilities',
  'inspectHost',
  'validateImage',
  'prepareSandbox',
  'startSandbox',
  'cancelSandbox',
  'inspectSandbox',
  'destroySandbox',
  'verifyIsolation',
]);

/** 可选方法。 */
export const OPTIONAL_PROVIDER_METHODS = Object.freeze([
  'sendInput', 'readOutput', 'collectArtifacts',
]);

/** 隔离等级。只有 `os-container` 及以上才算真实隔离。 */
export const ISOLATION_LEVELS = Object.freeze([
  'none',            // 无隔离（普通子进程）
  'process',         // 独立进程，但共享宿主文件系统/网络
  'os-container',    // 容器命名空间隔离
  'vm',              // 虚拟机
]);

export const ISOLATED_LEVELS = Object.freeze(['os-container', 'vm']);

/**
 * 校验 Provider 合同。
 */
export function validateProviderContract(provider) {
  const problems = [];
  if (!provider || typeof provider !== 'object') {
    return { ok: false, problems: ['Provider 必须是对象'] };
  }
  for (const m of REQUIRED_PROVIDER_METHODS) {
    if (typeof provider[m] !== 'function') problems.push(`缺少方法 ${m}`);
  }
  for (const m of OPTIONAL_PROVIDER_METHODS) {
    if (provider[m] !== undefined && typeof provider[m] !== 'function') {
      problems.push(`可选方法 ${m} 存在但不是函数`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 判断 Provider 是否提供真实 OS 级隔离。
 *
 * 不看自报字符串，看 capabilities.isolationLevel 是否在 ISOLATED_LEVELS 内。
 */
export function isOsIsolated(capabilities) {
  return ISOLATED_LEVELS.includes(capabilities?.isolationLevel);
}

/**
 * 断言 Provider 提供真实隔离，否则抛错。
 *
 * 生产 Runtime 必须调用这个，不能只信 `isolationLevel: 'os-container'` 字符串——
 * 调用方还应配合 `verifyIsolation()` 做运行时探测。
 */
export function assertOsIsolated(capabilities, { context = 'runtime' } = {}) {
  if (!isOsIsolated(capabilities)) {
    throw sandboxError(
      SANDBOX_ERROR.PRODUCTION_REQUIRES_ISOLATION,
      `${context} 需要 OS 级隔离，当前 Provider 的 isolationLevel=${JSON.stringify(capabilities?.isolationLevel)}`,
      { isolationLevel: capabilities?.isolationLevel, required: ISOLATED_LEVELS },
    );
  }
  return true;
}

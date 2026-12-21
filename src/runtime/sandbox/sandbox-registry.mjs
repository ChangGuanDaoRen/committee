// Sandbox Provider Registry（POC-07）。
//
// 生产模式只接受真实 OS 隔离的 Provider；test_only 才允许 Test Provider。

import { sandboxError, SANDBOX_ERROR } from './sandbox-errors.mjs';
import { validateProviderContract, isOsIsolated } from './sandbox-contract.mjs';

/**
 * 创建 Sandbox Registry。
 *
 * @param {object} [options]
 * @param {boolean} [options.allowTestProviders=false]
 */
export function createSandboxRegistry({ allowTestProviders = false } = {}) {
  const providers = new Map();

  function register(provider) {
    const contract = validateProviderContract(provider);
    if (!contract.ok) {
      throw sandboxError(
        SANDBOX_ERROR.POLICY_VIOLATION,
        `Sandbox Provider 不符合合同：${contract.problems.join('；')}`,
        { problems: contract.problems },
      );
    }
    const caps = provider.describeCapabilities();
    if (caps.testOnly === true && !allowTestProviders) {
      throw sandboxError(
        SANDBOX_ERROR.TEST_ONLY_PROVIDER,
        `本实例不允许注册测试用 Sandbox Provider：${caps.providerId}`,
        { providerId: caps.providerId },
      );
    }
    if (providers.has(caps.providerId)) {
      throw sandboxError(
        SANDBOX_ERROR.POLICY_VIOLATION,
        `Provider 重复注册：${caps.providerId}`,
      );
    }
    providers.set(caps.providerId, { provider, capabilities: caps });
    return caps;
  }

  function get(providerId) {
    return providers.get(providerId) ?? null;
  }

  function list() {
    return [...providers.values()].map((p) => ({
      providerId: p.capabilities.providerId,
      isolationLevel: p.capabilities.isolationLevel,
      osIsolated: p.capabilities.osIsolated === true,
      testOnly: p.capabilities.testOnly === true,
    }));
  }

  /**
   * 解析一个可用于生产执行的 Provider。
   *
   * 必须同时满足：存在、非 testOnly、声明 os 级隔离、运行时验证通过。
   */
  async function resolveForProduction(providerId) {
    const entry = providers.get(providerId);
    if (!entry) {
      throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE, `Provider 不存在：${providerId}`);
    }
    if (entry.capabilities.testOnly === true) {
      throw sandboxError(
        SANDBOX_ERROR.TEST_ONLY_PROVIDER,
        `生产模式不接受测试 Provider：${providerId}`,
      );
    }
    if (!isOsIsolated(entry.capabilities)) {
      throw sandboxError(
        SANDBOX_ERROR.PRODUCTION_REQUIRES_ISOLATION,
        `Provider ${providerId} 未声明 OS 级隔离`,
      );
    }
    const verified = await entry.provider.verifyIsolation();
    if (verified.verified !== true || verified.osIsolated !== true) {
      throw sandboxError(
        SANDBOX_ERROR.ISOLATION_UNVERIFIED,
        `Provider ${providerId} 的隔离能力运行时验证失败`,
        { checks: verified.checks, reason: verified.reason },
      );
    }
    return { provider: entry.provider, capabilities: entry.capabilities, verified };
  }

  function close() {
    for (const { provider } of providers.values()) {
      try { provider.close?.(); } catch { /* 忽略 */ }
    }
    providers.clear();
  }

  return Object.freeze({ register, get, list, resolveForProduction, close });
}

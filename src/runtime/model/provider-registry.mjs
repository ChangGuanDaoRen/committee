// Model Provider Registry（POC-12）。
//
// Provider 由宿主可信配置注册；Agent 请求只能引用 providerId，不能新增或覆盖配置。

import { ModelError, MODEL_ERROR } from './model-errors.mjs';

export function createModelProviderRegistry({ mode = 'production_locked' } = {}) {
  const providers = new Map();

  function register(provider, { enabled = true, testOnly = false } = {}) {
    if (!provider || typeof provider.generate !== 'function' || typeof provider.describeCapabilities !== 'function') {
      throw new ModelError('Provider 必须实现 describeCapabilities / generate', { code: MODEL_ERROR.REQUEST_INVALID });
    }
    const id = provider.providerId;
    if (typeof id !== 'string' || id === '') {
      throw new ModelError('Provider 缺少 providerId', { code: MODEL_ERROR.REQUEST_INVALID });
    }
    if (providers.has(id)) {
      throw new ModelError(`Provider ID 重复注册：${id}`, { code: MODEL_ERROR.REQUEST_INVALID });
    }
    if (testOnly && mode !== 'test_only') {
      throw new ModelError(`生产模式不允许注册测试 Provider：${id}`, { code: MODEL_ERROR.PROVIDER_NOT_ALLOWED });
    }
    providers.set(id, Object.freeze({ provider, providerId: id, enabled, testOnly }));
    return providers.get(id);
  }

  function get(providerId) {
    return providers.get(providerId) ?? null;
  }

  function resolve(providerId) {
    const record = providers.get(providerId);
    if (!record) throw new ModelError(`未注册的 Provider：${providerId}`, { code: MODEL_ERROR.PROVIDER_NOT_FOUND });
    if (!record.enabled) throw new ModelError(`Provider 已禁用：${providerId}`, { code: MODEL_ERROR.PROVIDER_DISABLED });
    return record;
  }

  function list() {
    return [...providers.values()].map((r) => ({
      providerId: r.providerId,
      enabled: r.enabled,
      testOnly: r.testOnly,
      capabilities: r.provider.describeCapabilities(),
    }));
  }

  async function closeAll() {
    for (const record of providers.values()) {
      try { await record.provider.close?.(); } catch { /* 忽略 */ }
    }
    providers.clear();
  }

  return Object.freeze({ register, get, resolve, list, closeAll });
}

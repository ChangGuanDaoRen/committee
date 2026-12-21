// Adapter Registry（POC-04）。
//
// 约束：
// - 注册属于系统配置，普通 Mandate 不能获得这个能力（对应 system.runtime.adapter.*）。
// - 不接受单次请求传入任意模块路径动态 import。
// - Adapter ID 唯一，Manifest 严格校验，身份校验失败不可启动。

import { RuntimeError, RUNTIME_ERROR, validateAdapterContract } from './contracts.mjs';
import { validateManifest } from './capability-manifest.mjs';

/**
 * 创建 Adapter Registry。
 *
 * @param {object} [options]
 * @param {boolean} [options.allowTestAdapters=false] 是否允许 test_only adapter（fake）
 */
export function createAdapterRegistry({ allowTestAdapters = false } = {}) {
  /** adapterId → record */
  const adapters = new Map();

  /**
   * 注册 Adapter。
   *
   * @param {object} entry
   * @param {object} entry.adapter Adapter 实例
   * @param {object} entry.manifest 原始 manifest（会被校验）
   * @param {boolean} [entry.enabled=true]
   * @param {boolean} [entry.testOnly=false]
   * @param {object} [entry.identity] 期望的身份信息（用于 attest 比对）
   */
  function register({ adapter, manifest: rawManifest, enabled = true, testOnly = false, identity = null }) {
    const contract = validateAdapterContract(adapter);
    if (!contract.ok) {
      throw new RuntimeError(
        `Adapter 不符合合同：${contract.problems.join('；')}`,
        { code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: contract.problems },
      );
    }
    const manifest = validateManifest(rawManifest);

    if (testOnly && !allowTestAdapters) {
      throw new RuntimeError(
        `本实例不允许注册测试专用 Adapter：${manifest.adapterId}`,
        { code: RUNTIME_ERROR.ADAPTER_DISABLED, details: { adapterId: manifest.adapterId } },
      );
    }
    if (adapters.has(manifest.adapterId)) {
      throw new RuntimeError(
        `Adapter ID 重复注册：${manifest.adapterId}`,
        { code: RUNTIME_ERROR.MANIFEST_INVALID, details: { adapterId: manifest.adapterId } },
      );
    }

    const record = Object.freeze({
      adapterId: manifest.adapterId,
      adapterVersion: manifest.adapterVersion,
      manifest,
      adapter,
      enabled,
      testOnly,
      identity,
      registeredAt: new Date().toISOString(),
    });
    adapters.set(manifest.adapterId, record);
    return record;
  }

  function get(adapterId) {
    return adapters.get(adapterId) ?? null;
  }

  function list() {
    return [...adapters.values()];
  }

  function has(adapterId) {
    return adapters.has(adapterId);
  }

  /**
   * 解析一个可用于启动的 Adapter。默认拒绝。
   *
   * 检查顺序：存在 → 启用 → 合同 → 身份。
   */
  async function resolveForRun(adapterId) {
    const record = adapters.get(adapterId);
    if (!record) {
      throw new RuntimeError(`未注册的 Adapter：${adapterId}`, {
        code: RUNTIME_ERROR.ADAPTER_NOT_FOUND, details: { adapterId },
      });
    }
    if (!record.enabled) {
      throw new RuntimeError(`Adapter 已禁用：${adapterId}`, {
        code: RUNTIME_ERROR.ADAPTER_DISABLED, details: { adapterId },
      });
    }

    // 身份核验：Adapter 自己报告的身份必须与注册时期望一致
    let attested = null;
    try {
      attested = await record.adapter.attestIdentity();
    } catch (error) {
      throw new RuntimeError(
        `Adapter 身份核验失败：${adapterId}：${error?.message ?? error}`,
        { code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, details: { adapterId }, cause: error },
      );
    }
    if (!attested || attested.adapterId !== record.adapterId) {
      throw new RuntimeError(
        `Adapter 自报身份不匹配：期望 ${record.adapterId}，收到 ${JSON.stringify(attested?.adapterId ?? null)}`,
        { code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, details: { adapterId, attested } },
      );
    }
    if (record.identity !== null) {
      for (const [key, expected] of Object.entries(record.identity)) {
        if (attested[key] !== expected) {
          throw new RuntimeError(
            `Adapter 身份字段 ${key} 不匹配：期望 ${JSON.stringify(expected)}，收到 ${JSON.stringify(attested[key])}`,
            { code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, details: { adapterId, key, expected, actual: attested[key] } },
          );
        }
      }
    }

    return { record, attested };
  }

  function close() {
    for (const record of adapters.values()) {
      try { record.adapter.close?.(); } catch { /* 忽略关闭错误 */ }
    }
    adapters.clear();
  }

  return Object.freeze({
    register,
    get,
    list,
    has,
    resolveForRun,
    close,
  });
}

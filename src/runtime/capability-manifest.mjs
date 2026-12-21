// Capability Manifest（POC-04）。
//
// Runtime 必须声明能力，不允许通过名字推断。
// unknown 不等于 true —— 这是刻意的：无法确认的能力不能当作可用。

import { RuntimeError, RUNTIME_ERROR } from './contracts.mjs';

/** 能力值三态。 */
export const CAPABILITY_VALUES = Object.freeze([true, false, 'unknown']);

/** 必须声明的布尔能力。 */
const REQUIRED_BOOLEAN_CAPABILITIES = Object.freeze([
  'textGeneration',
  'streaming',
  'cancellation',
  'resume',
  'inspect',
  'artifactCollection',
  'gatewayProxyOnly',
  'nativeTools',
  'directFileAccessTools',
  'directProcessExecution',
  'mcpTools',
  'networkTools',
]);

/** 必须为 false 的能力（本阶段硬约束）。 */
const MUST_BE_FALSE = Object.freeze([
  'nativeTools',
  'directFileAccessTools',
  'directProcessExecution',
  'mcpTools',
  'networkTools',
]);

/** 必须为 true 的能力（本阶段硬约束）。 */
const MUST_BE_TRUE = Object.freeze([
  'gatewayProxyOnly',
]);

function isCapabilityValue(v) {
  return v === true || v === false || v === 'unknown';
}

/**
 * 校验并规范化 Manifest。
 *
 * @returns {object} 规范化后的 manifest（frozen）
 */
export function validateManifest(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new RuntimeError('Manifest 必须是对象', { code: RUNTIME_ERROR.MANIFEST_INVALID });
  }
  const problems = [];

  for (const field of ['adapterId', 'adapterVersion', 'runtimeName', 'runtimeVersion']) {
    if (typeof raw[field] !== 'string' || raw[field].trim() === '') {
      problems.push(`${field} 必须是非空字符串`);
    }
  }
  if (!Number.isInteger(raw.protocolVersion) || raw.protocolVersion < 1) {
    problems.push('protocolVersion 必须是正整数');
  }
  if (!raw.capabilities || typeof raw.capabilities !== 'object') {
    problems.push('capabilities 必须是对象');
  }

  if (problems.length > 0) {
    throw new RuntimeError(`Manifest 不合法：${problems.join('；')}`, {
      code: RUNTIME_ERROR.MANIFEST_INVALID, details: { problems },
    });
  }

  const caps = {};
  for (const name of REQUIRED_BOOLEAN_CAPABILITIES) {
    const value = raw.capabilities[name];
    if (value === undefined) {
      // 缺失能力默认 false（不是 unknown，更不是 true）
      caps[name] = false;
      continue;
    }
    if (!isCapabilityValue(value)) {
      throw new RuntimeError(
        `能力 ${name} 的值必须是 true / false / "unknown"，收到 ${JSON.stringify(value)}`,
        { code: RUNTIME_ERROR.MANIFEST_INVALID, details: { capability: name, value } },
      );
    }
    caps[name] = value;
  }

  // 硬约束：这些能力不能声明为 true
  for (const name of MUST_BE_FALSE) {
    if (caps[name] === true) {
      throw new RuntimeError(
        `能力 ${name} 必须为 false：本阶段不允许 Runtime 拥有原生工具、文件、进程、MCP 或网络能力`,
        { code: RUNTIME_ERROR.GATEWAY_ONLY_VIOLATION, details: { capability: name } },
      );
    }
  }
  // 硬约束：必须声明 gatewayProxyOnly
  for (const name of MUST_BE_TRUE) {
    if (caps[name] !== true) {
      throw new RuntimeError(
        `能力 ${name} 必须为 true：Runtime 的工具能力只能通过 Committee Tool Gateway`,
        { code: RUNTIME_ERROR.GATEWAY_ONLY_VIOLATION, details: { capability: name } },
      );
    }
  }

  // costReporting 单独处理（字符串枚举）
  const costReporting = raw.capabilities.costReporting ?? 'unknown';
  if (!['supported', 'unknown'].includes(costReporting)) {
    throw new RuntimeError(
      `costReporting 必须是 "supported" 或 "unknown"，收到 ${JSON.stringify(costReporting)}`,
      { code: RUNTIME_ERROR.MANIFEST_INVALID, details: { costReporting } },
    );
  }

  return Object.freeze({
    adapterId: raw.adapterId,
    adapterVersion: raw.adapterVersion,
    runtimeName: raw.runtimeName,
    runtimeVersion: raw.runtimeVersion,
    protocolVersion: raw.protocolVersion,
    capabilities: Object.freeze({ ...caps, costReporting }),
  });
}

/**
 * 判断某能力是否「确实可用」。
 * unknown 与 false 都视为不可用 —— 这是 fail-closed 的核心。
 */
export function hasCapability(manifest, name) {
  return manifest?.capabilities?.[name] === true;
}

/** 断言某能力可用，否则抛 CAPABILITY_UNSUPPORTED。 */
export function assertCapability(manifest, name, { adapterId = null } = {}) {
  if (!hasCapability(manifest, name)) {
    const declared = manifest?.capabilities?.[name];
    throw new RuntimeError(
      `Adapter ${adapterId ?? manifest?.adapterId} 不支持能力 ${name}（声明值 ${JSON.stringify(declared)}）`,
      { code: RUNTIME_ERROR.CAPABILITY_UNSUPPORTED, details: { adapterId, capability: name, declared } },
    );
  }
  return true;
}

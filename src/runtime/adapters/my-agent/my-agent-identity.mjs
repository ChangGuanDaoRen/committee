// my-agent 身份核验（POC-04）。
//
// 目的：确认「我要接入的这份 my-agent 源码」确实是预期的、含所需入口的版本，
// 而不是被改动过、或缺关键导出的副本。
//
// 不做的事：
// - 不修改 my-agent 任何文件。
// - 不因为指纹不同就自动「修复」。
// - 不把 my-agent 的 Member/权限/密钥引入 Committee。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeError, RUNTIME_ERROR } from '../../contracts.mjs';

/** 期望的 my-agent 参考版本（不强制相等，差异必须记录）。 */
export const EXPECTED_MY_AGENT_REF = 'cfd52d0c917eca9f1e7c7ceb960fba8db2e61f52';

/** 必须存在的关键源码文件（相对 my-agent 根）。 */
const REQUIRED_SOURCE_FILES = Object.freeze([
  'package.json',
  'kernel/runtime/run-coordinator.mjs',
  'kernel/runtime/agent-loop.mjs',
  'kernel/model-client/index.mjs',
]);

/** 需要计算指纹的关键文件（用于识别未审阅的改动）。 */
const FINGERPRINT_FILES = Object.freeze([
  'package.json',
  'kernel/runtime/run-coordinator.mjs',
]);

function sha256File(file) {
  const buf = fs.readFileSync(file);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 核验 my-agent 源码身份。
 *
 * @param {object} options
 * @param {string} options.root my-agent 仓库根目录
 * @returns {object} attestation
 */
export function attestMyAgent({ root }) {
  if (typeof root !== 'string' || root === '') {
    throw new RuntimeError('my-agent root 必须是非空路径', {
      code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED,
    });
  }
  const resolved = path.resolve(root);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new RuntimeError(`my-agent 根目录不存在：${resolved}`, {
      code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, details: { root: resolved },
    });
  }

  // 1) 关键文件必须存在
  const missing = [];
  for (const rel of REQUIRED_SOURCE_FILES) {
    if (!fs.existsSync(path.join(resolved, rel))) missing.push(rel);
  }
  if (missing.length > 0) {
    throw new RuntimeError(
      `my-agent 缺少关键源码文件：${missing.join('、')}`,
      { code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, details: { missing } },
    );
  }

  // 2) package.json 必须是 my-agent
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(resolved, 'package.json'), 'utf8'));
  } catch (error) {
    throw new RuntimeError(`my-agent package.json 无法解析：${error?.message ?? error}`, {
      code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, cause: error,
    });
  }
  if (pkg.name !== 'my-agent') {
    throw new RuntimeError(`my-agent package.json name 不符：${String(pkg.name)}`, {
      code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, details: { name: pkg.name },
    });
  }

  // 3) runCoordinator 必须真实导出
  const coordinatorFile = path.join(resolved, 'kernel/runtime/run-coordinator.mjs');
  const coordinatorSource = fs.readFileSync(coordinatorFile, 'utf8');
  if (!/export\s+async\s+function\s+runCoordinator/.test(coordinatorSource)) {
    throw new RuntimeError('my-agent 未导出 runCoordinator（入口不匹配）', {
      code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED, details: { file: 'kernel/runtime/run-coordinator.mjs' },
    });
  }

  // 4) 关键文件指纹
  const fingerprints = {};
  for (const rel of FINGERPRINT_FILES) {
    fingerprints[rel] = sha256File(path.join(resolved, rel));
  }

  // 5) git HEAD（若可用；不可用不算失败）
  let gitHead = null;
  try {
    const headFile = path.join(resolved, '.git', 'HEAD');
    if (fs.existsSync(headFile)) {
      const head = fs.readFileSync(headFile, 'utf8').trim();
      if (head.startsWith('ref: ')) {
        const refPath = path.join(resolved, '.git', head.slice(5).trim());
        if (fs.existsSync(refPath)) gitHead = fs.readFileSync(refPath, 'utf8').trim();
      } else {
        gitHead = head;
      }
    }
  } catch { /* 读不到不影响接入 */ }

  const combined = crypto.createHash('sha256')
    .update(JSON.stringify({ name: pkg.name, version: pkg.version, fingerprints }))
    .digest('hex');

  return Object.freeze({
    adapterId: 'my-agent',
    runtimeName: 'my-agent',
    runtimeVersion: String(pkg.version ?? 'unknown'),
    identityKind: 'source-attested',
    root: resolved,
    gitHead,
    expectedRef: EXPECTED_MY_AGENT_REF,
    gitHeadMatchesExpected: gitHead === EXPECTED_MY_AGENT_REF,
    packageName: pkg.name,
    packageVersion: String(pkg.version ?? 'unknown'),
    fingerprints: Object.freeze(fingerprints),
    configurationFingerprint: combined,
    attestedAt: new Date().toISOString(),
  });
}

/**
 * 断言 my-agent 可用于接入。不满足就抛错（fail-closed），不「尽力而为」。
 */
export function assertMyAgentUsable(attestation) {
  if (!attestation || attestation.adapterId !== 'my-agent') {
    throw new RuntimeError('my-agent 身份核验缺失', { code: RUNTIME_ERROR.ADAPTER_IDENTITY_UNTRUSTED });
  }
  return attestation;
}

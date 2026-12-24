// Runtime 接入证据（POC-12）。
//
// 组件级 verified（12 项隔离判据）不等于 Runtime 真的用了它。
// 本模块记录「某次真实 Run 是通过 Windows AppContainer Launcher 启动的」，
// 并绑定 launcher hash / source hash / 时间 / runId。
// 过期或 hash 不匹配 → external_runtime_execution_readiness 不得为 ok。

import fs from 'node:fs';
import path from 'node:path';
import { computeSourceHash, sha256File, defaultEvidencePath } from './sandbox-evidence.mjs';

export const RUNTIME_INTEGRATION_SCHEMA_VERSION = 1;

export function runtimeIntegrationPath() {
  return process.env.COMMITTEE_RUNTIME_EVIDENCE
    || path.join(path.dirname(defaultEvidencePath()), 'runtime-integration.json');
}

export function recordRuntimeIntegration({
  runId, adapterId, providerId, launcherPath, launcherSha256,
  workerPid = null, jobObject = null, networkMode = 'none', workspace = null,
  tokenVerified = false, jobVerified = false, now = () => Date.now(),
}) {
  const doc = {
    schemaVersion: RUNTIME_INTEGRATION_SCHEMA_VERSION,
    recordedAt: new Date(now()).toISOString(),
    runId,
    adapterId,
    providerId,
    launcherPath,
    launcherSha256,
    sourceHash: computeSourceHash(),
    workerPid,
    jobObject,
    networkMode,
    workspacePresent: Boolean(workspace),
    tokenVerified,
    jobVerified,
  };
  const file = runtimeIntegrationPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return doc;
}

export function loadRuntimeIntegration({
  platform = process.platform,
  file = runtimeIntegrationPath(),
  maxAgeHours = 24,
  now = () => Date.now(),
} = {}) {
  if (platform !== 'win32') {
    return { status: 'not_applicable', reason: '非 Windows 平台', doc: null };
  }
  if (!fs.existsSync(file)) return { status: 'missing', reason: '没有 Runtime 接入证据', doc: null };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    return { status: 'invalid', reason: '证据不可解析', doc: null };
  }
  if (doc.schemaVersion !== RUNTIME_INTEGRATION_SCHEMA_VERSION) {
    return { status: 'invalid', reason: 'schemaVersion 不匹配', doc: null };
  }
  if (doc.sourceHash !== computeSourceHash()) {
    return { status: 'stale', reason: '源码已变更，Runtime 证据失效', doc: null };
  }
  if (!doc.launcherPath || !fs.existsSync(doc.launcherPath) || sha256File(doc.launcherPath) !== doc.launcherSha256) {
    return { status: 'stale', reason: 'Launcher 不存在或 hash 不匹配', doc: null };
  }
  const at = Date.parse(doc.recordedAt ?? '');
  if (!Number.isFinite(at)) return { status: 'invalid', reason: 'recordedAt 非法', doc: null };
  if (now() - at > maxAgeHours * 3600000) {
    return { status: 'stale', reason: `Runtime 证据超过 ${maxAgeHours} 小时`, doc: null };
  }
  if (doc.networkMode !== 'none') return { status: 'invalid', reason: 'Runtime 证据记录的网络模式不是 none', doc: null };
  if (doc.tokenVerified !== true || doc.jobVerified !== true) {
    return { status: 'invalid', reason: '缺少 Worker Token / Job Object 验证', doc: null };
  }
  return { status: 'valid', reason: null, doc };
}

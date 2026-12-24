// Windows 原生沙箱证据链（POC-11.2）。
//
// 设计目标：PASS 只能来自真实执行的测试证据，不能来自硬编码布尔值。
//
// 证据由 `scripts/sandbox-windows-test.mjs` 在本机 Windows 上运行生成，
// 写入 `temp/sandbox-evidence/sandbox-evidence.json`（temp/ 已被 .gitignore 忽略）。
// 状态模块读取该文件并校验：
//   - 平台必须是 win32
//   - sourceHash 必须与当前 launcher/probe 源码一致（代码改了旧 PASS 立即失效）
//   - 二进制文件存在且 hash 一致
//   - 生成时间不超过 maxAgeDays
//
// 任何一项不满足 → 所有判据降级为 unknown，readiness 不会因旧证据变成 verified。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeExecutionBuildManifest } from '../../evidence/execution-build-manifest.mjs';

export const SANDBOX_EVIDENCE_SCHEMA_VERSION = 1;

/** 12 项判据（顺序即报告顺序）。 */
export const SANDBOX_CRITERIA = Object.freeze([
  'sensitiveFileReadDenied',
  'unauthorizedWriteDenied',
  'workspaceWriteAfterGrant',
  'networkDeniedByDefault',
  'subprocessIsolationInherited',
  'jobObjectResourceLimits',
  'registryAccessDenied',
  'processTreeCleanupOnExit',
  'handleInheritanceWhitelist',
  'environmentIsolation',
  'aclRestore',
  'commandLineArgumentBoundary',
]);

export const SANDBOX_CRITERION_LABELS = Object.freeze({
  sensitiveFileReadDenied: '敏感文件读取拒绝',
  unauthorizedWriteDenied: '未授权写入拒绝',
  workspaceWriteAfterGrant: '授权工作区写入',
  networkDeniedByDefault: '默认网络拒绝',
  subprocessIsolationInherited: '子进程隔离继承',
  jobObjectResourceLimits: 'Job Object 资源限制',
  registryAccessDenied: '注册表访问边界',
  processTreeCleanupOnExit: '进程树清理',
  handleInheritanceWhitelist: '句柄继承白名单',
  environmentIsolation: '环境变量隔离',
  aclRestore: 'ACL 恢复',
  commandLineArgumentBoundary: '命令行参数边界',
});

export const CRITERION_RESULT = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  UNKNOWN: 'unknown',
});

export function repoRoot() {
  return path.resolve(import.meta.dirname, '../../../..');
}

export function defaultEvidencePath() {
  return process.env.COMMITTEE_SANDBOX_EVIDENCE
    || path.join(repoRoot(), 'temp', 'sandbox-evidence', 'sandbox-evidence.json');
}

export function evidenceBinDir() {
  return path.dirname(defaultEvidencePath());
}

export function launcherSourcePath() {
  return path.join(import.meta.dirname, 'native-launcher', 'sandbox-launcher.c');
}

export function probeSourcePath() {
  return path.join(import.meta.dirname, 'native-launcher', 'isolation-probe.c');
}

export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

/** 源码哈希：完整 Execution Build Manifest（所有安全相关 Runtime 文件）。 */
export function computeSourceHash() {
  const manifest = computeExecutionBuildManifest();
  const hash = crypto.createHash('sha256');
  hash.update(`${manifest.version}\0${manifest.hash}`);
  return hash.digest('hex');
}

function emptyCriteria(reason) {
  const out = {};
  for (const name of SANDBOX_CRITERIA) {
    out[name] = { result: CRITERION_RESULT.UNKNOWN, detail: reason, errorCode: null };
  }
  return out;
}

/**
 * 读取并校验证据。
 *
 * @returns {{status:'valid'|'missing'|'stale'|'invalid', meta:object|null, criteria:object}}
 */
export function loadSandboxEvidence({
  platform = process.platform,
  evidencePath = defaultEvidencePath(),
  maxAgeDays = 7,
  now = () => Date.now(),
} = {}) {
  if (platform !== 'win32') {
    return { status: 'missing', meta: { reason: `平台 ${platform} 不适用` }, criteria: emptyCriteria('平台不适用') };
  }
  if (!fs.existsSync(evidencePath)) {
    return { status: 'missing', meta: { reason: '没有本机测试证据文件' }, criteria: emptyCriteria('未运行本机测试') };
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  } catch (error) {
    return { status: 'invalid', meta: { reason: `证据文件不可解析：${error.message}` }, criteria: emptyCriteria('证据不可解析') };
  }
  if (doc?.schemaVersion !== SANDBOX_EVIDENCE_SCHEMA_VERSION) {
    return { status: 'invalid', meta: { reason: '证据 schemaVersion 不匹配' }, criteria: emptyCriteria('证据版本不匹配') };
  }
  if (doc.platform !== 'win32') {
    return { status: 'invalid', meta: { reason: '证据不是 Windows 生成' }, criteria: emptyCriteria('证据平台不匹配') };
  }

  const currentHash = computeSourceHash();
  if (doc.sourceHash !== currentHash) {
    return {
      status: 'stale',
      meta: { reason: '源码已变更，旧证据失效', evidenceSourceHash: doc.sourceHash, currentSourceHash: currentHash },
      criteria: emptyCriteria('证据与当前源码不匹配'),
    };
  }

  const generatedAt = Date.parse(doc.generatedAt ?? '');
  if (!Number.isFinite(generatedAt)) {
    return { status: 'invalid', meta: { reason: 'generatedAt 非法' }, criteria: emptyCriteria('证据时间非法') };
  }
  const ageDays = (now() - generatedAt) / 86400000;
  if (ageDays > maxAgeDays) {
    return {
      status: 'stale',
      meta: { reason: `证据已过期（${ageDays.toFixed(1)} 天 > ${maxAgeDays} 天）` },
      criteria: emptyCriteria('证据过期'),
    };
  }

  for (const [key, file] of [['launcher', doc.launcherPath], ['probe', doc.probePath]]) {
    if (!file || !fs.existsSync(file)) {
      return {
        status: 'stale',
        meta: { reason: `证据引用的 ${key} 二进制不存在：${file ?? '(null)'}` },
        criteria: emptyCriteria('测试二进制缺失'),
      };
    }
    const expected = key === 'launcher' ? doc.launcherSha256 : doc.probeSha256;
    if (!expected || sha256File(file) !== expected) {
      return {
        status: 'stale',
        meta: { reason: `${key} 二进制 hash 与证据不一致` },
        criteria: emptyCriteria('测试二进制不匹配'),
      };
    }
  }

  const criteria = {};
  for (const name of SANDBOX_CRITERIA) {
    const entry = doc.criteria?.[name];
    if (!entry || !Object.values(CRITERION_RESULT).includes(entry.result)) {
      criteria[name] = { result: CRITERION_RESULT.UNKNOWN, detail: '证据缺少该判据', errorCode: null };
    } else {
      criteria[name] = {
        result: entry.result,
        detail: entry.detail ?? '',
        errorCode: entry.errorCode ?? null,
      };
    }
  }

  return {
    status: 'valid',
    meta: {
      generatedAt: doc.generatedAt,
      ageDays,
      build: doc.build ?? null,
      windowsVersion: doc.windowsVersion ?? null,
      launcherSha256: doc.launcherSha256,
      probeSha256: doc.probeSha256,
      launcherPath: doc.launcherPath,
      probePath: doc.probePath,
      sourceHash: doc.sourceHash,
      compiler: doc.compiler ?? null,
      hostControl: doc.hostControl ?? null,
    },
    criteria,
  };
}

/** 汇总判据 → 计数与 readiness。 */
export function summarizeCriteria(criteria) {
  const counts = { pass: 0, fail: 0, unknown: 0 };
  const passing = [];
  const failing = [];
  const unknown = [];
  for (const name of SANDBOX_CRITERIA) {
    const result = criteria?.[name]?.result ?? CRITERION_RESULT.UNKNOWN;
    if (result === CRITERION_RESULT.PASS) { counts.pass += 1; passing.push(name); }
    else if (result === CRITERION_RESULT.FAIL) { counts.fail += 1; failing.push(name); }
    else { counts.unknown += 1; unknown.push(name); }
  }
  return { counts, passing, failing, unknown };
}

export function computeReadiness(criteria) {
  const { counts } = summarizeCriteria(criteria);
  if (counts.pass === SANDBOX_CRITERIA.length) return 'verified';
  if (counts.pass > 0) return 'partially_verified';
  return 'not_verified';
}

// Windows 原生执行隔离状态（POC-11.2）。
//
// 事实来源：本机真实测试证据（temp/sandbox-evidence/sandbox-evidence.json），
// 由 scripts/sandbox-windows-test.mjs 实际执行生成。
//
// 硬规则：
//   - 没有证据 → 所有判据 unknown，readiness = not_verified
//   - 证据过期 / 源码变更 / 二进制 hash 不匹配 → 所有判据 unknown（不沿用旧 PASS）
//   - 非 Windows → not_applicable，绝不显示 Windows 安全验证通过
//   - 只有 12 项全部 pass 才可能是 verified；任何 fail/unknown 都阻止 verified
//
// 生产 Runtime 继续 fail-closed：本模块只报告状态，不接入执行路径。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  SANDBOX_CRITERIA, SANDBOX_CRITERION_LABELS, CRITERION_RESULT,
  loadSandboxEvidence, summarizeCriteria, computeReadiness, defaultEvidencePath,
} from './sandbox-evidence.mjs';

export const WINDOWS_SANDBOX_READINESS = Object.freeze({
  NOT_APPLICABLE: 'not_applicable',
  NOT_VERIFIED: 'not_verified',
  PARTIALLY_VERIFIED: 'partially_verified',
  VERIFIED: 'verified',
});

export { SANDBOX_CRITERIA, SANDBOX_CRITERION_LABELS, CRITERION_RESULT };

function toolchainProbe() {
  const gcc = spawnSync('gcc', ['-dumpmachine'], { encoding: 'utf8' });
  if (gcc.status === 0) {
    const target = String(gcc.stdout).trim();
    return { available: true, name: 'gcc', target, mingw: target.includes('mingw') };
  }
  return { available: false, name: null, target: null, mingw: false };
}

function headersProbe() {
  const r = spawnSync('gcc', ['-fsyntax-only', '-x', 'c', '-'], {
    input: '#include <windows.h>\n#include <userenv.h>\n#include <securityappcontainer.h>\n#include <aclapi.h>\n',
    stdio: ['pipe', 'ignore', 'pipe'],
    encoding: 'utf8',
  });
  return { appContainerHeaders: r.status === 0 };
}

function windowsBuild() {
  try {
    const release = spawnSync('cmd', ['/c', 'ver'], { encoding: 'utf8' }).stdout || '';
    const m = String(release).match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * 探测本机 Windows 原生隔离条件与测试证据。
 */
export function probeWindowsSandbox({
  platform = process.platform,
  evidencePath = defaultEvidencePath(),
  maxAgeDays = 7,
  now = () => Date.now(),
} = {}) {
  const isWindows = platform === 'win32';
  if (!isWindows) {
    const criteria = {};
    for (const name of SANDBOX_CRITERIA) {
      criteria[name] = { result: CRITERION_RESULT.UNKNOWN, detail: `平台 ${platform}：不适用`, errorCode: null };
    }
    return Object.freeze({
      platform, isWindows: false, applicable: false,
      readiness: WINDOWS_SANDBOX_READINESS.NOT_APPLICABLE,
      reason: `平台 ${platform}：Windows 原生沙箱不适用`,
      criteria,
      counts: { pass: 0, fail: 0, unknown: SANDBOX_CRITERIA.length },
      verifiedCriteria: {},
      unverifiedCriteria: [...SANDBOX_CRITERIA],
      evidence: { status: 'not_applicable', path: evidencePath, meta: null },
    });
  }

  const toolchain = toolchainProbe();
  const headers = toolchain.available ? headersProbe() : { appContainerHeaders: false };
  const pocSource = path.join(import.meta.dirname, 'native-launcher', 'sandbox-launcher.c');
  const evidence = loadSandboxEvidence({ platform, evidencePath, maxAgeDays, now });
  const summary = summarizeCriteria(evidence.criteria);
  const readiness = evidence.status === 'valid'
    ? computeReadiness(evidence.criteria)
    : WINDOWS_SANDBOX_READINESS.NOT_VERIFIED;

  const verifiedCriteria = {};
  for (const name of summary.passing) verifiedCriteria[name] = true;

  return Object.freeze({
    platform,
    isWindows: true,
    build: windowsBuild(),
    toolchain,
    headers,
    pocSourcePresent: fs.existsSync(pocSource),
    gateway: 'appcontainer',
    readiness,
    criteria: evidence.criteria,
    counts: summary.counts,
    verifiedCriteria,
    unverifiedCriteria: [...summary.unknown, ...summary.failing],
    failingCriteria: summary.failing,
    evidence: {
      status: evidence.status,
      path: evidencePath,
      meta: evidence.meta,
      maxAgeDays,
    },
    note: evidence.status === 'valid'
      ? `证据来自 ${evidence.meta.generatedAt}（${evidence.meta.ageDays.toFixed(1)} 天前）`
      : `证据不可用（${evidence.status}）：${evidence.meta?.reason ?? ''}`,
  });
}

/** 只有 12 项全部 pass 且证据有效，才算 OS 级隔离成立。 */
export function isNativeSandboxVerified(probe) {
  return probe?.readiness === WINDOWS_SANDBOX_READINESS.VERIFIED
    && (probe.unverifiedCriteria ?? []).length === 0
    && probe.evidence?.status === 'valid';
}

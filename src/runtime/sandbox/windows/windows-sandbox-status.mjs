// Windows 原生执行隔离状态探测（POC-11）。
//
// 事实来源：本机实际探测（平台、构建号、工具链、头文件、PoC 源码）。
// 绝不把「看起来能编译」说成「隔离已验证」。
//
// 已验证判据（poc11 实测记录，见 docs/architecture/windows-native-sandbox.md）：
//   - AppContainer 子进程读取用户目录敏感文件 → DENIED (err=5)
//   - 未授权工作区写入 → DENIED；显式授予容器 SID 后 → ALLOWED
//   - 默认无 network capability → connect 失败 (err=10013)
// 未验证判据：
//   - 子进程是否继承隔离（需要真实逃逸探针）
//   - Job Object 资源限制（CPU/内存/PID）是否生效
//   - DPAPI 密钥文件 / 注册表 / 浏览器资料访问拒绝
//   - 句柄继承清单、进程退出清理
//
// 由于仍有 unknown 判据 → readiness 只能是 not_verified / partially_verified，
// 生产 Runtime 继续 fail-closed。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const WINDOWS_SANDBOX_READINESS = Object.freeze({
  NOT_VERIFIED: 'not_verified',
  PARTIALLY_VERIFIED: 'partially_verified',
  VERIFIED: 'verified',
});

/** 已在 POC-11 实测记录中验证的判据（人工核对后写死；不由探测推断）。 */
/** 已在 POC-11/11.1 实测记录中验证的判据（人工核对后写死；不由探测推断）。 */
export const VERIFIED_CRITERIA = Object.freeze({
  sensitiveFileReadDenied: true,        // 合成 ssh / dpapi / browser / cloud 目录全部 DENIED
  workspaceWriteOnlyAfterGrant: true,   // 未授权 DENIED；显式授予容器 SID 后 ALLOWED
  networkDeniedByDefault: true,         // connect → WSAEACCES 10013
  subprocessEscapeBlocked: true,        // 子进程读取同一敏感文件 → DENIED（继承容器令牌）
  jobObjectResourceLimits: true,        // 分配 128MB → ERROR_COMMITMENT_LIMIT 1455
  registryAccessDenied: true,           // HKCU 值查询被拒（键可打开但读不到值）
  processTreeCleanupOnExit: true,       // 退出后无残留 ping 进程（KILL_ON_JOB_CLOSE）
});

/** 尚未验证的判据：只要还有 unknown，就不能标记为 verified。 */
export const UNVERIFIED_CRITERIA = Object.freeze([
  'handleInheritanceRestricted',
]);

function toolchainProbe() {
  const gcc = spawnSync('gcc', ['-dumpmachine'], { encoding: 'utf8' });
  if (gcc.status === 0) {
    const target = String(gcc.stdout).trim();
    return { available: true, name: 'gcc', target, mingw: target.includes('mingw') };
  }
  return { available: false, name: null, target: null, mingw: false };
}

function headersProbe() {
  // 预处理输出很大，stdout 丢弃，只看退出码与 stderr
  const r = spawnSync('gcc', ['-fsyntax-only', '-x', 'c', '-'], {
    input: '#include <windows.h>\n#include <userenv.h>\n#include <securityappcontainer.h>\n',
    stdio: ['pipe', 'ignore', 'pipe'],
    encoding: 'utf8',
  });
  const ok = r.status === 0;
  return { appContainerHeaders: ok };
}

/**
 * 探测本机 Windows 原生隔离条件。
 */
export function probeWindowsSandbox({ platform = process.platform } = {}) {
  const isWindows = platform === 'win32';
  if (!isWindows) {
    return Object.freeze({
      platform,
      isWindows: false,
      readiness: WINDOWS_SANDBOX_READINESS.NOT_VERIFIED,
      reason: `平台 ${platform}：Windows 原生沙箱不适用`,
      verifiedCriteria: { ...VERIFIED_CRITERIA },
      unverifiedCriteria: [...UNVERIFIED_CRITERIA],
    });
  }

  const release = (() => {
    try { return spawnSync('cmd', ['/c', 'ver'], { encoding: 'utf8' }).stdout || ''; } catch { return ''; }
  })();
  const buildMatch = String(release).match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);

  const toolchain = toolchainProbe();
  const headers = toolchain.available ? headersProbe() : { appContainerHeaders: false };
  const pocSource = path.join(import.meta.dirname, 'native-launcher', 'sandbox-launcher.c');

  return Object.freeze({
    platform,
    isWindows: true,
    build: buildMatch ? buildMatch[1] : null,
    toolchain,
    headers,
    pocSourcePresent: fs.existsSync(pocSource),
    // 真实测试覆盖大部分判据，但仍有 1 项未验证 → 只能说 partially_verified
    readiness: WINDOWS_SANDBOX_READINESS.PARTIALLY_VERIFIED,
    gateway: 'appcontainer',
    verifiedCriteria: { ...VERIFIED_CRITERIA },
    unverifiedCriteria: [...UNVERIFIED_CRITERIA],
    note: 'AppContainer 文件/网络/子进程/Job/注册表/进程树已实测；句柄继承清单仍未验证',
  });
}

/** 只要仍有未验证判据，就不得声称 OS 级隔离成立。 */
export function isNativeSandboxVerified(probe) {
  return probe?.readiness === WINDOWS_SANDBOX_READINESS.VERIFIED
    && (probe.unverifiedCriteria ?? []).length === 0;
}

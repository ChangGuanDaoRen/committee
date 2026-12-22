// Sandbox 策略（POC-07）。
//
// 集中定义「什么样的容器配置才算安全」。Provider 必须按这个策略启动，
// 违反即拒绝（fail-closed），不能靠「Provider 自己觉得没问题」。

import { sandboxError, SANDBOX_ERROR } from './sandbox-errors.mjs';

/** 默认资源限制。 */
export const DEFAULT_RESOURCE_LIMITS = Object.freeze({
  memoryMb: 512,
  cpus: 1.0,
  pidsLimit: 128,
  timeoutMs: 60_000,
  maxOutputBytes: 1024 * 1024, // 1 MB
});

/** 禁止挂载的宿主路径前缀（区分大小写归一化后比较）。 */
export const FORBIDDEN_MOUNT_PATTERNS = Object.freeze([
  /docker\.sock$/i,                 // Docker Socket
  /[\\/]\.ssh([\\/]|$)/i,           // SSH 密钥
  /[\\/]\.aws([\\/]|$)/i,
  /[\\/]\.config([\\/]|$)/i,
  /[\\/]\.env$/i,
  /[\\/]AppData([\\/]|$)/i,         // Windows 用户配置
  /[\\/]Users[\\/][^\\/]+[\\/]Documents/i,
  /^[A-Za-z]:[\\/]?$/,              // 整个盘符根
  /^[\\/]$/,                        // Unix 根
  /[\\/]my-agent[\\/]data([\\/]|$)/i, // 旧项目生产数据
  /[\\/]my-agent[\\/]members([\\/]|$)/i,
]);

/** 允许挂载的宿主根（只读依赖）。 */
export const ALLOWED_READONLY_ROOTS = Object.freeze([
  // my-agent 源码可以只读挂载，但 data/members 被 FORBIDDEN 规则挡住
]);

/**
 * 校验一个 sandbox 请求是否符合策略。
 *
 * @param {object} request
 * @param {Array<{hostPath, containerPath, readOnly}>} request.mounts
 * @param {string} request.networkMode
 * @param {object} request.resourceLimits
 * @param {boolean} request.privileged
 * @param {string[]} request.capAdd
 */
export function validateSandboxRequest(request) {
  const problems = [];

  // 网络：默认 none，只允许 none
  const networkMode = request.networkMode ?? 'none';
  if (networkMode !== 'none') {
    problems.push({
      code: SANDBOX_ERROR.NETWORK_NOT_ALLOWED,
      message: `本阶段只允许 network=none，收到 ${networkMode}`,
    });
  }

  // 特权：禁止
  if (request.privileged === true) {
    problems.push({
      code: SANDBOX_ERROR.PRIVILEGED_FORBIDDEN,
      message: '禁止 privileged 容器',
    });
  }

  // capabilities：只允许 drop，不允许 add
  if (Array.isArray(request.capAdd) && request.capAdd.length > 0) {
    problems.push({
      code: SANDBOX_ERROR.POLICY_VIOLATION,
      message: `禁止添加 Linux capabilities：${request.capAdd.join(',')}`,
    });
  }

  // 挂载：必须显式声明，且不得命中禁止模式；只有 per-run 目录可写
  const mounts = Array.isArray(request.mounts) ? request.mounts : [];
  for (const mount of mounts) {
    const hostPath = String(mount?.hostPath ?? '');
    if (hostPath === '') {
      problems.push({ code: SANDBOX_ERROR.POLICY_VIOLATION, message: '挂载必须声明 hostPath' });
      continue;
    }
    const normalized = hostPath.replace(/\\/g, '/');
    for (const pattern of FORBIDDEN_MOUNT_PATTERNS) {
      if (pattern.test(normalized)) {
        problems.push({
          code: SANDBOX_ERROR.FORBIDDEN_MOUNT,
          message: `禁止挂载该路径：${hostPath}`,
        });
        break;
      }
    }
    // 可写挂载只允许 per-run 目录（由调用方通过 writableRunRoot 标记）
    if (mount.readOnly !== true && request.writableRunRoot !== hostPath) {
      problems.push({
        code: SANDBOX_ERROR.WRITABLE_MOUNT_FORBIDDEN,
        message: `只有 per-run 目录可写，收到可写挂载：${hostPath}`,
      });
    }
  }

  // 资源限制必须存在且在合理范围
  const limits = { ...DEFAULT_RESOURCE_LIMITS, ...(request.resourceLimits ?? {}) };
  if (!Number.isInteger(limits.memoryMb) || limits.memoryMb < 64 || limits.memoryMb > 8192) {
    problems.push({ code: SANDBOX_ERROR.POLICY_VIOLATION, message: `memoryMb 超出范围：${limits.memoryMb}` });
  }
  if (typeof limits.cpus !== 'number' || limits.cpus <= 0 || limits.cpus > 8) {
    problems.push({ code: SANDBOX_ERROR.POLICY_VIOLATION, message: `cpus 超出范围：${limits.cpus}` });
  }
  if (!Number.isInteger(limits.pidsLimit) || limits.pidsLimit < 16 || limits.pidsLimit > 4096) {
    problems.push({ code: SANDBOX_ERROR.POLICY_VIOLATION, message: `pidsLimit 超出范围：${limits.pidsLimit}` });
  }

  if (problems.length > 0) {
    throw sandboxError(
      problems[0].code,
      `Sandbox 策略拒绝：${problems.map((p) => p.message).join('；')}`,
      { problems },
    );
  }
  return { ok: true, limits, networkMode };
}

/** 生成 Docker 启动参数（供 Docker Provider 使用，也便于测试断言）。 */
export function buildDockerArgs({
  image, mounts = [], limits = {}, command = [], env = [],
  writableRunRoot = null,
}) {
  // ---- 安全前置：必须自己校验，不能假设调用方已经校验过 ----
  // POC-09 修复的真实 fail-open：POC-07 的 buildDockerArgs 直接遍历 mounts
  // 拼参数，不做任何检查。任何调用方只要绕过 validateSandboxRequest，
  // 就能把 /var/run/docker.sock 挂进容器——等于把宿主机 root 交出去。
  const validated = validateSandboxRequest({
    networkMode: 'none',
    mounts,
    resourceLimits: limits,
    writableRunRoot,
  });
  if (!validated.ok) {
    const first = validated.problems[0];
    const err = sandboxError(
      first.code ?? SANDBOX_ERROR.POLICY_VIOLATION,
      first.message ?? 'Sandbox 参数不合规',
      { problems: validated.problems },
    );
    throw err;
  }

  const merged = { ...DEFAULT_RESOURCE_LIMITS, ...limits };
  const args = [
    'run', '--rm',
    '--network', 'none',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', String(merged.pidsLimit),
    '--memory', `${merged.memoryMb}m`,
    '--cpus', String(merged.cpus),
    // 非 Root 用户（node 镜像默认 uid 1000；显式指定避免依赖镜像默认）
    '--user', '1000:1000',
    // 临时目录：可写但不可执行
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
  ];

  for (const mount of mounts) {
    const mode = mount.readOnly === true ? 'ro' : 'rw';
    args.push('-v', `${mount.hostPath}:${mount.containerPath}:${mode}`);
  }
  for (const e of env) args.push('-e', e);

  args.push(image, ...command);
  return args;
}

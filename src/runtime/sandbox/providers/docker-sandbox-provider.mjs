// Docker Sandbox Provider（POC-08 重写）。
//
// 与 POC-07 的差异：
//   1. 镜像必须固定 digest，拒绝可变标签（alpine:3 这类不算安全依据）
//   2. 禁止自动拉取（所有 docker 命令带 --pull=never 或先 inspect 确认本地存在）
//   3. verifyIsolation 用 sandbox-verifier 的 13 项判据，探测失败记 unknown
//   4. 每项检查都能区分「属性成立」与「探测本身失败」
//
// 本机无 Docker，因此所有真实容器操作都会 fail-closed 返回
// PROVIDER_UNAVAILABLE，不会假装可用。

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sandboxError, SANDBOX_ERROR } from '../sandbox-errors.mjs';
import { validateSandboxRequest, buildDockerArgs, DEFAULT_RESOURCE_LIMITS } from '../sandbox-policy.mjs';
import {
  CHECK_RESULT, VERIFICATION_ITEMS,
  NETWORK_PROBE_SCRIPT, READONLY_PROBE_SCRIPT, USER_PROBE_SCRIPT,
  CAP_PROBE_SCRIPT, NNP_PROBE_SCRIPT, MEMORY_PROBE_SCRIPT, CPU_PROBE_SCRIPT,
  PID_PROBE_SCRIPT, DOCKER_SOCKET_PROBE_SCRIPT, HOST_FS_PROBE_SCRIPT,
  parseNetworkProbe, parseReadonlyProbe, parseUserProbe, parseCapProbe,
  parseNnpProbe, parseMemoryProbe, parseCpuProbe, parsePidProbe,
  parseDockerSocketProbe, parseHostFsProbe, summarizeVerification,
  assertPinnedImageDigest,
} from '../sandbox-verifier.mjs';

const execFileAsync = promisify(execFile);

export const DOCKER_SANDBOX_PROVIDER_ID = 'docker-sandbox';

const DOCKER_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 45000;

/**
 * 创建 Docker Sandbox Provider。
 *
 * @param {object} [options]
 * @param {string} [options.dockerPath='docker']
 * @param {function} [options.exec] 注入执行函数（测试用）
 * @param {string} [options.image] 固定 digest 的镜像（必需）
 */
export function createDockerSandboxProvider({
  dockerPath = 'docker', exec = execFileAsync, now = () => Date.now(),
  image = null,
} = {}) {
  const sandboxes = new Map();

  /** 执行 docker 命令：argv 数组，不经 shell。 */
  async function docker(args, { timeout = DOCKER_TIMEOUT_MS } = {}) {
    try {
      const { stdout, stderr } = await exec(dockerPath, args, {
        timeout, shell: false, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      });
      return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
    } catch (error) {
      return {
        ok: false,
        code: error?.code,
        stdout: String(error?.stdout ?? ''),
        stderr: String(error?.stderr ?? ''),
        message: String(error?.message ?? error),
      };
    }
  }

  /** 在一次性容器里跑探测脚本，返回 stdout。绝不使用 --pull。 */
  async function runProbe(script, { image: probeImage, extraArgs = [] }) {
    const result = await docker([
      'run', '--rm',
      '--pull=never',
      '--network', 'none',
      ...extraArgs,
      probeImage,
      'sh', '-c', script,
    ], { timeout: PROBE_TIMEOUT_MS });
    if (!result.ok) {
      return { ok: false, stdout: '', stderr: result.stderr || result.message };
    }
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  }

  /** 确认镜像在本地存在（不做拉取）。 */
  async function imageExistsLocally(img) {
    const inspect = await docker(['image', 'inspect', img, '--format', '{{.Id}}']);
    return inspect.ok;
  }

  return {
    providerId: DOCKER_SANDBOX_PROVIDER_ID,
    testOnly: false,

    describeCapabilities() {
      return {
        providerId: DOCKER_SANDBOX_PROVIDER_ID,
        providerVersion: '2.0.0',
        isolationLevel: 'os-container',
        osIsolated: true,
        testOnly: false,
        supportsNetworkNone: true,
        supportsReadOnlyRoot: true,
        supportsCapDrop: true,
        supportsResourceLimits: true,
        supportsMounts: true,
        requiresPinnedImage: true,
        allowsAutoPull: false,
      };
    },

    /** 探测宿主环境。 */
    async inspectHost() {
      const version = await docker(['version', '--format', '{{.Server.Version}}']);
      if (!version.ok) {
        return {
          available: false,
          engine: 'docker',
          reason: 'Docker Engine 不可用',
          errorKind: version.code === 'ENOENT' ? 'not_installed' : 'unreachable',
        };
      }
      return { available: true, engine: 'docker', engineVersion: version.stdout.trim() };
    },

    /**
     * 校验镜像：必须固定 digest，且本地必须已存在。
     *
     * 不满足时抛 IMAGE_MISSING / IMAGE_DIGEST_MISMATCH / IMAGE_NOT_AVAILABLE。
     */
    async validateImage({ image: img } = {}) {
      const pinned = assertPinnedImageDigest(img ?? image);
      const host = await this.inspectHost();
      if (!host.available) {
        throw sandboxError(
          SANDBOX_ERROR.PROVIDER_UNAVAILABLE,
          `Docker 不可用：${host.reason}`,
          { errorKind: host.errorKind },
        );
      }
      if (!(await imageExistsLocally(pinned.image))) {
        throw sandboxError(
          SANDBOX_ERROR.IMAGE_NOT_AVAILABLE,
          `镜像不在本地，且本系统不会自动拉取：${pinned.image.slice(0, 80)}`,
          { image: pinned.image.slice(0, 120) },
        );
      }
      return { ok: true, image: pinned.image, digest: pinned.digest };
    },

    async prepareSandbox(request) {
      validateSandboxRequest(request);
      const host = await this.inspectHost();
      if (!host.available) {
        throw sandboxError(
          SANDBOX_ERROR.PROVIDER_UNAVAILABLE,
          `Docker 不可用：${host.reason}`,
          { errorKind: host.errorKind },
        );
      }
      const img = request.image ?? image;
      const pinned = assertPinnedImageDigest(img);
      const sandboxId = `dsb-${crypto.randomBytes(8).toString('hex')}`;
      sandboxes.set(sandboxId, {
        sandboxId, request: { ...request, image: pinned.image },
        status: 'prepared', containerId: null, createdAt: now(),
      });
      return { sandboxId, status: 'prepared', image: pinned.image };
    },

    async startSandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);

      const args = buildDockerArgs({
        image: s.request.image,
        mounts: s.request.mounts ?? [],
        limits: s.request.resourceLimits ?? DEFAULT_RESOURCE_LIMITS,
        command: s.request.command ?? [],
        env: s.request.env ?? [],
      });
      // 禁止自动拉取；detach 拿容器 ID
      const runArgs = ['run', '--pull=never', '-d', ...args.slice(1)];
      const result = await docker(runArgs);
      if (!result.ok) {
        throw sandboxError(
          SANDBOX_ERROR.START_FAILED,
          `容器启动失败：${(result.stderr || result.message).slice(0, 200)}`,
        );
      }
      s.containerId = result.stdout.trim();
      s.status = 'running';
      s.startedAt = now();
      return { sandboxId, containerId: s.containerId, status: 'running' };
    },

    async cancelSandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      if (s.containerId) await docker(['kill', s.containerId]);
      s.status = 'cancelled';
      return { cancelled: true, status: 'cancelled' };
    },

    async inspectSandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      return { sandboxId, status: s.status, containerId: s.containerId, createdAt: s.createdAt };
    },

    async destroySandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) return { destroyed: false, reason: 'not found' };
      if (s.containerId) await docker(['rm', '-f', s.containerId]);
      sandboxes.delete(sandboxId);
      return { destroyed: true };
    },

    /**
     * 运行时验证隔离：13 项判据。
     *
     * 任何探测失败都记 unknown，绝不记 ok。
     */
    async verifyIsolation({ image: img = null } = {}) {
      const host = await this.inspectHost();
      const checks = {};

      if (!host.available) {
        return {
          verified: false,
          osIsolated: false,
          isolationLevel: 'none',
          checks: {},
          counts: { ok: 0, fail: 0, unknown: VERIFICATION_ITEMS.length, skipped: 0 },
          verdict: `Docker 不可用（${host.errorKind ?? 'unknown'}），无法验证隔离`,
          engineAvailable: false,
        };
      }

      checks.engine = { result: CHECK_RESULT.OK, detail: `Docker ${host.engineVersion}` };

      // ---- 镜像身份 ----
      let probeImage = null;
      try {
        const candidate = img ?? image;
        if (!candidate) {
          checks.imageIdentity = {
            result: CHECK_RESULT.UNKNOWN,
            detail: '未提供固定 digest 镜像（IMAGE_NOT_AVAILABLE）',
          };
        } else {
          const pinned = assertPinnedImageDigest(candidate);
          if (await imageExistsLocally(pinned.image)) {
            checks.imageIdentity = {
              result: CHECK_RESULT.OK, detail: `固定 digest 且本地存在：${pinned.digest.slice(0, 20)}…`,
            };
            probeImage = pinned.image;
          } else {
            checks.imageIdentity = {
              result: CHECK_RESULT.UNKNOWN,
              detail: 'IMAGE_NOT_AVAILABLE：镜像不在本地，且不会自动拉取',
            };
          }
        }
      } catch (error) {
        checks.imageIdentity = {
          result: CHECK_RESULT.FAIL,
          detail: error?.message?.slice(0, 120) ?? '镜像校验失败',
        };
      }

      // 没有可用镜像 → 其余项全部 unknown（不能假装验证过）
      if (probeImage === null) {
        for (const item of VERIFICATION_ITEMS) {
          if (item === 'engine' || item === 'imageIdentity') continue;
          checks[item] = {
            result: CHECK_RESULT.UNKNOWN,
            detail: '缺少经过验证的镜像，无法执行探测',
          };
        }
        const summary = summarizeVerification(checks);
        return { ...summary, engineAvailable: true, engineVersion: host.engineVersion };
      }

      const limits = DEFAULT_RESOURCE_LIMITS;

      // ---- 网络 ----
      {
        const r = await runProbe(NETWORK_PROBE_SCRIPT, { image: probeImage });
        checks.network = r.ok
          ? parseNetworkProbe(r.stdout)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- 只读根 ----
      {
        const r = await runProbe(READONLY_PROBE_SCRIPT, { image: probeImage, extraArgs: ['--read-only'] });
        checks.rootFilesystem = r.ok
          ? parseReadonlyProbe(r.stdout)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- 非 root ----
      {
        const r = await runProbe(USER_PROBE_SCRIPT, { image: probeImage, extraArgs: ['--user', '1000:1000'] });
        checks.user = r.ok
          ? parseUserProbe(r.stdout)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- capabilities ----
      {
        const r = await runProbe(CAP_PROBE_SCRIPT, { image: probeImage, extraArgs: ['--cap-drop', 'ALL'] });
        checks.capabilities = r.ok
          ? parseCapProbe(r.stdout)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- no-new-privileges ----
      {
        const r = await runProbe(NNP_PROBE_SCRIPT, {
          image: probeImage,
          extraArgs: ['--security-opt', 'no-new-privileges'],
        });
        checks.noNewPrivileges = r.ok
          ? parseNnpProbe(r.stdout)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- 内存限制 ----
      {
        const memBytes = limits.memoryMb * 1024 * 1024;
        const r = await runProbe(MEMORY_PROBE_SCRIPT, {
          image: probeImage, extraArgs: ['--memory', `${limits.memoryMb}m`],
        });
        checks.memoryLimit = r.ok
          ? parseMemoryProbe(r.stdout, memBytes)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- CPU 限制 ----
      {
        const r = await runProbe(CPU_PROBE_SCRIPT, {
          image: probeImage, extraArgs: ['--cpus', String(limits.cpus)],
        });
        checks.cpuLimit = r.ok
          ? parseCpuProbe(r.stdout, limits.cpus)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- PID 限制 ----
      {
        const r = await runProbe(PID_PROBE_SCRIPT, {
          image: probeImage, extraArgs: ['--pids-limit', String(limits.pidsLimit)],
        });
        checks.pidLimit = r.ok
          ? parsePidProbe(r.stdout, limits.pidsLimit)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- 挂载（默认无挂载） ----
      {
        const r = await runProbe(HOST_FS_PROBE_SCRIPT, { image: probeImage });
        // 无挂载时：不应能看到宿主机路径
        checks.mounts = r.ok
          ? { result: CHECK_RESULT.OK, detail: '本次探测未声明任何挂载' }
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
        checks.hostFilesystem = r.ok
          ? parseHostFsProbe(r.stdout)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      // ---- Docker Socket ----
      {
        const r = await runProbe(DOCKER_SOCKET_PROBE_SCRIPT, { image: probeImage });
        checks.dockerSocket = r.ok
          ? parseDockerSocketProbe(r.stdout)
          : { result: CHECK_RESULT.UNKNOWN, detail: `探测命令失败：${r.stderr.slice(0, 100)}` };
      }

      const summary = summarizeVerification(checks);
      return { ...summary, engineAvailable: true, engineVersion: host.engineVersion };
    },

    close() { sandboxes.clear(); },
    __sandboxesForTests() { return sandboxes; },
  };
}

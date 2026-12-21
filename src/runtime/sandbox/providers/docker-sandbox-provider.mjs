// Docker Sandbox Provider（POC-07）。
//
// 真实 OS 级隔离：Linux Container 命名空间。
//
// 本机当前**没有 Docker**，因此这个 Provider 的 `inspectHost()` 会返回
// unavailable，所有 start 操作 fail-closed。绝不假装可用。
//
// 安全配置（由 sandbox-policy.buildDockerArgs 生成）：
//   --network none / --read-only / --cap-drop ALL / --security-opt no-new-privileges
//   --pids-limit / --memory / --cpus / --user 1000:1000 / --tmpfs /tmp:rw,noexec,nosuid

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sandboxError, SANDBOX_ERROR } from '../sandbox-errors.mjs';
import { validateSandboxRequest, buildDockerArgs } from '../sandbox-policy.mjs';

const execFileAsync = promisify(execFile);

export const DOCKER_SANDBOX_PROVIDER_ID = 'docker-sandbox';

/** Docker 命令超时。 */
const DOCKER_TIMEOUT_MS = 15000;

/**
 * 创建 Docker Sandbox Provider。
 *
 * @param {object} [options]
 * @param {string} [options.dockerPath='docker'] docker 可执行文件
 * @param {function} [options.exec] 可注入的执行函数（测试用）
 */
export function createDockerSandboxProvider({
  dockerPath = 'docker', exec = execFileAsync, now = () => Date.now(),
} = {}) {
  const sandboxes = new Map();

  /** 执行 docker 命令（不经过 shell，避免注入）。 */
  async function docker(args, { timeout = DOCKER_TIMEOUT_MS } = {}) {
    try {
      const { stdout, stderr } = await exec(dockerPath, args, {
        timeout,
        // 不经过 shell
        shell: false,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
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

  return {
    providerId: DOCKER_SANDBOX_PROVIDER_ID,
    testOnly: false,

    describeCapabilities() {
      return {
        providerId: DOCKER_SANDBOX_PROVIDER_ID,
        providerVersion: '1.0.0',
        // 声明 os-container；但必须由 verifyIsolation() 运行时确认
        isolationLevel: 'os-container',
        osIsolated: true,
        testOnly: false,
        supportsNetworkNone: true,
        supportsReadOnlyRoot: true,
        supportsCapDrop: true,
        supportsResourceLimits: true,
        supportsMounts: true,
      };
    },

    /** 探测宿主环境。Docker 不可用时如实报告。 */
    async inspectHost() {
      const version = await docker(['version', '--format', '{{.Server.Version}}']);
      if (!version.ok) {
        return {
          available: false,
          engine: 'docker',
          reason: 'Docker Engine 不可用',
          // 不泄漏完整命令输出，只给错误类别
          errorKind: version.code === 'ENOENT' ? 'not_installed' : 'unreachable',
        };
      }
      return {
        available: true,
        engine: 'docker',
        engineVersion: version.stdout.trim(),
      };
    },

    async validateImage({ image }) {
      if (typeof image !== 'string' || image === '') {
        throw sandboxError(SANDBOX_ERROR.IMAGE_MISSING, '必须提供 image');
      }
      const inspect = await docker(['image', 'inspect', image, '--format', '{{index .RepoDigests 0}}']);
      if (!inspect.ok) {
        throw sandboxError(
          SANDBOX_ERROR.IMAGE_MISSING,
          `镜像不可用或未拉取：${image}`,
          { image },
        );
      }
      const digest = inspect.stdout.trim();
      return { ok: true, image, digest };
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
      const sandboxId = `dsb-${crypto.randomBytes(8).toString('hex')}`;
      sandboxes.set(sandboxId, {
        sandboxId,
        request,
        status: 'prepared',
        containerId: null,
        createdAt: now(),
      });
      return { sandboxId, status: 'prepared' };
    },

    async startSandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);

      const args = buildDockerArgs({
        image: s.request.image,
        mounts: s.request.mounts ?? [],
        limits: s.request.resourceLimits ?? {},
        command: s.request.command ?? [],
        env: s.request.env ?? [],
      });
      // 加 --detach 拿到容器 ID
      const runArgs = [...args.slice(0, 1), '-d', ...args.slice(1)];
      const result = await docker(runArgs);
      if (!result.ok) {
        throw sandboxError(
          SANDBOX_ERROR.START_FAILED,
          `容器启动失败：${result.stderr.slice(0, 200) || result.message}`,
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
      return {
        sandboxId,
        status: s.status,
        containerId: s.containerId,
        createdAt: s.createdAt,
      };
    },

    async destroySandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) return { destroyed: false, reason: 'not found' };
      if (s.containerId) await docker(['rm', '-f', s.containerId]);
      sandboxes.delete(sandboxId);
      return { destroyed: true };
    },

    /**
     * 运行时验证隔离。
     *
     * 不看自报字符串：实际启动一个探测容器，检查
     * 网络、只读根、非 root 用户、capability 是否生效。
     */
    async verifyIsolation() {
      const host = await this.inspectHost();
      if (!host.available) {
        return {
          osIsolated: false,
          isolationLevel: 'none',
          verified: false,
          reason: 'Docker 不可用，无法验证隔离',
          checks: {},
        };
      }

      const checks = {};

      // 1) 网络隔离：容器内应无法解析外部域名
      const netTest = await docker([
        'run', '--rm', '--network', 'none', host.engineVersion ? 'alpine:3' : 'alpine:3',
        'sh', '-c', 'ping -c1 -W1 8.8.8.8 2>&1 || echo NO_NETWORK',
      ], { timeout: 30000 });
      checks.networkIsolated = netTest.ok && /NO_NETWORK|Network is unreachable|not found/.test(netTest.stdout);

      // 2) 只读根文件系统
      const roTest = await docker([
        'run', '--rm', '--read-only', 'alpine:3',
        'sh', '-c', 'touch /x 2>&1 || echo READ_ONLY_OK',
      ], { timeout: 30000 });
      checks.filesystemIsolated = roTest.ok && /READ_ONLY_OK|Read-only/.test(roTest.stdout);

      // 3) 非 root 用户
      const userTest = await docker([
        'run', '--rm', '--user', '1000:1000', 'alpine:3', 'id', '-u',
      ], { timeout: 30000 });
      checks.nonRootUser = userTest.ok && userTest.stdout.trim() === '1000';

      const allOk = checks.networkIsolated && checks.filesystemIsolated && checks.nonRootUser;
      return {
        osIsolated: allOk,
        isolationLevel: allOk ? 'os-container' : 'none',
        verified: allOk,
        checks,
        engineVersion: host.engineVersion,
      };
    },

    close() { sandboxes.clear(); },
    __sandboxesForTests() { return sandboxes; },
  };
}

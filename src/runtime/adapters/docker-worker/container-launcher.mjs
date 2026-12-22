// Container Launcher（POC-09）。
//
// 负责把 Worker 真正跑进 Docker 容器，并用 stdin/stdout 做 Bridge。
//
// 设计选择：Docker CLI + stdio，而不是把 Docker Socket 挂进容器。
//   优点：容器内不需要 docker CLI、不需要 socket、Parent 完全掌控生命周期。
//
// 安全参数（全部来自 sandbox-policy.buildDockerArgs，不在这里散落）：
//   --pull=never --network none --read-only --cap-drop ALL
//   --security-opt no-new-privileges --pids-limit --memory --cpus
//   --user 1000:1000 --tmpfs /tmp:rw,noexec,nosuid
//
// 额外（本文件）：
//   --workdir /workspace（只读源码挂载 + 可写 workspace 分开）
//   -v <runWorkspace>:/workspace:rw
//   -v <appDir>:/app:ro
//
// 绝不：--privileged / host network / docker.sock 挂载 / 宿主机敏感目录。

import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { buildDockerArgs, DEFAULT_RESOURCE_LIMITS } from '../../sandbox/sandbox-policy.mjs';
import { assertPinnedImageDigest } from '../../sandbox/sandbox-verifier.mjs';

const execFileAsync = promisify(execFile);

/** 容器启动错误。 */
export class ContainerError extends Error {
  constructor(message, { code = 'CONTAINER_ERROR', details = null } = {}) {
    super(message);
    this.name = 'ContainerError';
    this.code = code;
    this.details = details;
  }
}

export const CONTAINER_ERROR = Object.freeze({
  DOCKER_UNAVAILABLE: 'CONTAINER_DOCKER_UNAVAILABLE',
  IMAGE_MISSING: 'CONTAINER_IMAGE_MISSING',
  IMAGE_NOT_PINNED: 'CONTAINER_IMAGE_NOT_PINNED',
  START_FAILED: 'CONTAINER_START_FAILED',
  MOUNT_FORBIDDEN: 'CONTAINER_MOUNT_FORBIDDEN',
});

/**
 * 创建 Container Launcher。
 *
 * @param {object} options
 * @param {string} options.dockerPath
 * @param {function} [options.spawnImpl] 可注入（测试用）
 * @param {function} [options.execImpl] 可注入（测试用）
 */
export function createContainerLauncher({
  dockerPath = 'docker',
  spawnImpl = spawn,
  execImpl = execFileAsync,
  now = () => Date.now(),
} = {}) {
  /** 执行 docker 命令（argv 数组，不经 shell）。 */
  async function docker(args, { timeout = 20000 } = {}) {
    try {
      const { stdout, stderr } = await execImpl(dockerPath, args, {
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

  /** 探测 Docker Engine。 */
  async function inspectEngine() {
    const v = await docker(['version', '--format', '{{.Server.Version}}']);
    if (!v.ok) {
      return {
        available: false,
        reason: 'Docker Engine 不可用',
        errorKind: v.code === 'ENOENT' ? 'not_installed' : 'unreachable',
      };
    }
    return { available: true, engineVersion: v.stdout.trim() };
  }

  /** 确认镜像本地存在（不拉取）。 */
  async function imageExists(image) {
    const r = await docker(['image', 'inspect', image, '--format', '{{.Id}}']);
    return r.ok;
  }

  /**
   * 构造容器参数。
   *
   * @param {object} options
   * @param {string} options.image 固定 digest 镜像
   * @param {string} options.runWorkspace 宿主上的 workspace 目录（可写）
   * @param {string} options.appDir 宿主上的只读源码目录
   * @param {object} [options.limits]
   */
  function buildRunArgs({ image, runWorkspace, appDir, limits = DEFAULT_RESOURCE_LIMITS }) {
    const pinned = assertPinnedImageDigest(image);

    // 挂载白名单：只有 workspace(rw) 与 app(ro)
    const mounts = [
      { hostPath: appDir, containerPath: '/app', readOnly: true },
      { hostPath: runWorkspace, containerPath: '/workspace', readOnly: false },
    ];

    const base = buildDockerArgs({
      image: pinned.image,
      mounts,
      limits,
      command: [],
      env: [],
      // workspace 是唯一允许可写的挂载点
      writableRunRoot: runWorkspace,
    });

    // 在镜像名之前插入 -i（保持 stdin 打开给 Bridge）与 workdir
    // buildDockerArgs 返回形如 ['run','--network','none',...,IMAGE,'cmd'...]
    const imageIndex = base.findIndex((a) => a === pinned.image);
    const head = base.slice(0, imageIndex);
    const tail = base.slice(imageIndex);

    // buildDockerArgs 已含 'run' 与 '--rm'；这里只补 -i / --pull=never / --workdir。
    const headRest = head.slice(1).filter((a) => a !== '--rm');
    return [
      'run',
      '--pull=never',
      '-i',
      '--rm',
      ...headRest,
      '--workdir', '/workspace',
      ...tail,
    ];
  }

  /**
   * 启动容器。
   *
   * 返回 { containerId, child, stdin, stdout, stderr }。
   * 用 `docker run -d` 拿 containerId，再用 `docker attach` 接 stdio 不行——
   * attach 在 -i 模式下可行，但为了 stdin/stdout Bridge 更简单可靠，
   * 这里用前台 `docker run -i` 并把 stdio 直接接管道。
   */
  async function start({ image, runWorkspace, appDir, limits, onStdout, onStderr } = {}) {
    const engine = await inspectEngine();
    if (!engine.available) {
      throw new ContainerError(`Docker 不可用：${engine.reason}`, {
        code: CONTAINER_ERROR.DOCKER_UNAVAILABLE, details: { errorKind: engine.errorKind },
      });
    }
    let pinned;
    try {
      pinned = assertPinnedImageDigest(image);
    } catch (error) {
      throw new ContainerError(error.message, {
        code: CONTAINER_ERROR.IMAGE_NOT_PINNED, details: { image: String(image).slice(0, 80) },
      });
    }
    if (!(await imageExists(pinned.image))) {
      throw new ContainerError(`镜像不在本地（不会自动拉取）：${pinned.image.slice(0, 60)}`, {
        code: CONTAINER_ERROR.IMAGE_MISSING, details: { image: pinned.image.slice(0, 100) },
      });
    }

    const args = buildRunArgs({ image: pinned.image, runWorkspace, appDir, limits });

    const child = spawnImpl(dockerPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });

    const startedAt = now();
    const containerIdPromise = new Promise((resolve) => {
      // 用 docker run --cidfile 更可靠，但这里保持简单：
      // 前台运行时容器 ID 不在 stdout（stdout 是协议通道），
      // 因此改用 `docker ps` 按 label 查。见 resolveContainerId()。
      resolve(null);
    });

    if (onStdout) child.stdout.on('data', onStdout);
    if (onStderr) child.stderr.on('data', onStderr);

    return {
      child,
      args,
      image: pinned.image,
      startedAt,
      containerIdPromise,
      /** 关闭 stdin（Worker 读到 EOF 会退出）。 */
      closeStdin() { try { child.stdin.end(); } catch { /* 已关 */ } },
      /** 发送取消信号（SIGTERM → 容器收到后由 docker 转发）。 */
      cancel() { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } },
      /** 等待退出。 */
      wait() {
        return new Promise((resolve) => {
          child.once('close', (code, signal) => resolve({ code, signal, endedAt: now() }));
        });
      },
    };
  }

  /** 列出带指定 label 的容器。 */
  async function listContainers({ label }) {
    const r = await docker([
      'ps', '-a', '--filter', `label=${label}`, '--format', '{{.ID}}\t{{.Status}}\t{{.Names}}',
    ]);
    if (!r.ok) return [];
    return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
      const [id, status, name] = line.split('\t');
      return { id, status, name };
    });
  }

  /** 强制销毁容器。 */
  async function destroy(containerId) {
    if (typeof containerId !== 'string' || containerId === '') {
      return { destroyed: false, reason: 'no container id' };
    }
    const r = await docker(['rm', '-f', containerId]);
    return { destroyed: r.ok, stderr: r.stderr.slice(0, 200) };
  }

  /** 检查容器是否在运行。 */
  async function isRunning(containerId) {
    if (typeof containerId !== 'string' || containerId === '') return { running: false, known: false };
    const r = await docker(['inspect', '--format', '{{.State.Running}}', containerId]);
    if (!r.ok) return { running: false, known: true, reason: 'not_found' };
    return { running: r.stdout.trim() === 'true', known: true };
  }

  /** 读取容器日志（stderr 通道，不是协议通道）。 */
  async function logs(containerId, { tail = 200 } = {}) {
    if (typeof containerId !== 'string' || containerId === '') return '';
    const r = await docker(['logs', '--tail', String(tail), containerId]);
    return `${r.stdout}${r.stderr}`.slice(0, 64 * 1024);
  }

  return Object.freeze({
    inspectEngine,
    imageExists,
    buildRunArgs,
    start,
    listContainers,
    destroy,
    isRunning,
    logs,
  });
}

// Docker Worker Runtime Adapter（POC-09）。
//
// 这是把 Worker 真正放进容器的执行引擎。
//
// 架构：
//   Runtime Service → Dispatcher → 本 Adapter → Container Launcher
//     → Docker 容器（只跑 bridge/worker.mjs）→ stdin/stdout Bridge
//     → Parent（Tool Gateway）
//
// 硬约束：
//   - 容器不拥有组织权限、不拥有工具权限、不连数据库、不连模型 API
//   - 容器不能自行启动容器（无 docker socket）
//   - 容器不能联网（--network none）
//   - 容器只能写自己的 workspace
//   - 没有 Docker 时 fail-closed，绝不退化成本机进程
//   - 模型可见工具仍只有 committee_tool_invoke（由 worker.mjs 保证）
//
// 诚实声明：本 Adapter 不接真实模型 API。模型调用由 Parent 代理，
// 本阶段用测试 Fixture 验证链路。

import crypto from 'node:crypto';
import { RuntimeError, RUNTIME_ERROR } from '../../contracts.mjs';
import { createContainerLauncher, CONTAINER_ERROR } from './container-launcher.mjs';
import { createWorkspaceManager } from './workspace-manager.mjs';
import {
  createLineDecoder, makeMessage, encodeMessage, BRIDGE_PROTOCOL_VERSION,
} from '../../bridge/protocol.mjs';

export const DOCKER_WORKER_ADAPTER_ID = 'docker-worker';

/** 容器 label（用于回收孤儿容器）。 */
export const CONTAINER_LABEL_KEY = 'committee.worker';
export const CONTAINER_RUN_LABEL_KEY = 'committee.run';

/**
 * 创建 Docker Worker Adapter。
 *
 * @param {object} options
 * @param {string} options.image 固定 digest 的 Worker 镜像
 * @param {string} options.dataDir Committee 数据目录
 * @param {string} [options.appDir] 只读源码目录（默认用镜像内 /app）
 * @param {object} [options.limits]
 * @param {object} [options.launcher] 可注入
 * @param {object} [options.workspaceManager] 可注入
 * @param {function} [options.now]
 */
export function createDockerWorkerAdapter({
  image,
  dataDir,
  appDir = null,
  limits = undefined,
  launcher = null,
  workspaceManager = null,
  now = () => Date.now(),
} = {}) {
  if (typeof image !== 'string' || image === '') {
    throw new RuntimeError('Docker Worker Adapter 需要 image（固定 digest）', {
      code: RUNTIME_ERROR.INVALID_INPUT,
    });
  }
  if (typeof dataDir !== 'string' || dataDir === '') {
    throw new RuntimeError('Docker Worker Adapter 需要 dataDir', {
      code: RUNTIME_ERROR.INVALID_INPUT,
    });
  }

  const containerLauncher = launcher ?? createContainerLauncher({ now });
  const workspaces = workspaceManager ?? createWorkspaceManager({ dataDir });

  /** runId → 运行时状态 */
  const runs = new Map();

  function stateOf(runId) {
    return runs.get(runId) ?? null;
  }

  /**
   * 处理容器 stdout 的协议消息。
   *
   * 严格区分通道：
   *   stdout → 只接受 Bridge 协议 JSONL
   *   stderr → 只当普通日志
   * 协议解析失败只记录，不影响容器存活（避免误杀）。
   */
  function attachBridge(state) {
    const decoder = createLineDecoder({
      onMessage: (msg) => handleMessage(state, msg),
      onError: (error) => {
        state.protocolErrors = (state.protocolErrors ?? 0) + 1;
        state.lastProtocolError = String(error?.message ?? error).slice(0, 200);
      },
    });
    state.handleStdout = (chunk) => decoder.push(String(chunk));
  }

  /** 处理一条已解析的协议消息。 */
  function handleMessage(state, msg) {
    const payload = msg.payload ?? {};
    if (msg.type === 'bridge.ready') {
      state.readyAt = now();
      state.phase = 'running';
      return;
    }
    if (msg.type === 'bridge.tool.request') {
      const reply = (ok, result, error) => {
        try {
          state.child?.stdin.write(encodeMessage(makeMessage({
            type: 'bridge.tool.response',
            runId: state.runId,
            requestId: msg.requestId,
            payload: { ok, result: result ?? null, error: error ?? null },
          })));
        } catch { /* 管道已断 */ }
      };
      const pending = state.onToolRequest?.(msg);
      if (pending && typeof pending.then === 'function') {
        pending.then((r) => reply(r?.ok !== false, r?.result, r?.error))
          .catch((error) => reply(false, null, String(error?.message ?? error).slice(0, 300)));
      } else if (pending) {
        reply(pending.ok !== false, pending.result, pending.error);
      } else {
        reply(false, null, 'Parent 未提供工具代理');
      }
      return;
    }
    if (msg.type === 'run.completed' || msg.type === 'run.failed' || msg.type === 'run.cancelled') {
      const status = msg.type === 'run.completed' ? 'completed'
        : (msg.type === 'run.failed' ? 'failed' : 'cancelled');
      state.terminal = {
        status,
        result: payload.result ?? null,
        error: payload.error ?? null,
        at: now(),
      };
      state.phase = status;
    }
  }

  return {
    adapterId: DOCKER_WORKER_ADAPTER_ID,
    adapterVersion: '1.0.0',

    describeCapabilities() {
      return {
        adapterId: DOCKER_WORKER_ADAPTER_ID,
        adapterVersion: '1.0.0',
        // 12 项能力三态
        capabilities: {
          start: true,
          cancel: true,
          pause: false,
          resume: false,
          streaming: true,
          tools: true,
          artifacts: true,
          network: false,
          filesystem: true,
          gpu: false,
          sandbox: true,
          deterministicReplay: false,
        },
        sandboxRequired: true,
        sandboxProvider: 'docker-sandbox',
        sandboxPolicyVersion: 'poc-09-docker-worker-v1',
        sandboxImageDigest: image.includes('@sha256:') ? image.split('@')[1] : null,
        networkPolicy: 'none',
        filesystemPolicy: 'workspace-only',
        // 明确声明：本 Adapter 不接真实模型
        liveModel: false,
        bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION,
      };
    },

    /** 身份核验：镜像必须固定 digest。 */
    attestIdentity() {
      if (!/@sha256:[0-9a-f]{64}$/.test(image)) {
        return {
          attested: false,
          reason: '镜像未固定 digest',
          identity: { adapterId: DOCKER_WORKER_ADAPTER_ID, image },
        };
      }
      return {
        attested: true,
        identity: {
          adapterId: DOCKER_WORKER_ADAPTER_ID,
          image,
          digest: image.split('@')[1],
          isolationKind: 'docker-container',
        },
      };
    },

    /** 准备：创建 workspace。 */
    async prepare(invocationContext) {
      const runId = invocationContext?.runId;
      if (typeof runId !== 'string' || runId === '') {
        throw new RuntimeError('prepare 需要 runId', { code: RUNTIME_ERROR.INVALID_INPUT });
      }
      const workspace = workspaces.createWorkspace(runId);
      workspaces.artifactOutPath(runId);
      runs.set(runId, {
        runId,
        workspace,
        phase: 'prepared',
        createdAt: now(),
        child: null,
        terminal: null,
      });
    },

    /**
     * 启动 Worker 容器。
     *
     * @param {object} input
     * @param {string} input.runId
     * @param {string} input.text
     * @param {function} [input.onToolRequest] Parent 侧工具代理
     */
    async startRun({ runId, text = '', onToolRequest = null, invocationContext = null } = {}) {
      if (typeof runId !== 'string' || runId === '') {
        throw new RuntimeError('startRun 需要 runId', { code: RUNTIME_ERROR.INVALID_INPUT });
      }

      const state = stateOf(runId) ?? {
        runId, workspace: workspaces.createWorkspace(runId),
        phase: 'prepared', createdAt: now(), child: null, terminal: null,
      };
      state.onToolRequest = onToolRequest;
      state.outSequence = 0;
      runs.set(runId, state);

      const workspace = workspaces.workspacePath(runId);

      // 容器启动：失败必须 fail-closed（不退化成本机进程）
      let started;
      try {
        started = await containerLauncher.start({
          image,
          runWorkspace: workspace,
          appDir: appDir ?? workspace, // 无 appDir 时只用镜像内 /app
          limits,
          onStdout: (chunk) => state.handleStdout?.(chunk),
          onStderr: (chunk) => {
            state.lastStderr = String(chunk).slice(-2000);
          },
        });
      } catch (error) {
        state.phase = 'failed';
        if (error instanceof Error && error.code === CONTAINER_ERROR.DOCKER_UNAVAILABLE) {
          throw new RuntimeError('Docker 不可用，Docker Worker 无法启动（fail-closed）', {
            code: RUNTIME_ERROR.SANDBOX_UNAVAILABLE,
            details: { reason: error.message },
            cause: error,
          });
        }
        throw new RuntimeError(`容器启动失败：${error.message}`, {
          code: RUNTIME_ERROR.START_FAILED, cause: error,
        });
      }

      state.child = started.child;
      state.args = started.args;
      state.phase = 'starting';
      state.startedAt = now();
      attachBridge(state);

      // 握手：发 start 消息（含 runId / text / 协议版本）
      const startMsg = makeMessage({
        type: 'run.start',
        runId,
        payload: { text, protocolVersion: BRIDGE_PROTOCOL_VERSION },
      });
      try {
        started.child.stdin.write(encodeMessage(startMsg));
      } catch (error) {
        state.phase = 'failed';
        throw new RuntimeError(`向容器写入 start 消息失败：${error.message}`, {
          code: RUNTIME_ERROR.START_FAILED, cause: error,
        });
      }

      // 等待 ready（有超时）
      const readyDeadline = now() + 30000;
      while (state.readyAt === undefined && now() < readyDeadline) {
        if (state.terminal) break;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 50));
      }

      if (state.readyAt === undefined && !state.terminal) {
        state.phase = 'failed';
        try { started.cancel(); } catch { /* 忽略 */ }
        throw new RuntimeError('容器 Worker 未在超时内就绪', {
          code: RUNTIME_ERROR.OUTCOME_UNKNOWN,
          details: { runId, stderr: state.lastStderr ?? null },
        });
      }

      return {
        externalRunId: `container:${runId}`,
        externalSessionId: null,
        containerId: null, // 前台 docker run 不返回 ID；由 ps 按 label 查（见 listContainers）
        workerPid: null,
        // 明确：容器内运行，不是宿主机进程
        runtimeKind: 'docker-container',
        isolationKind: 'os-container',
      };
    },

    async cancelRun({ runId } = {}) {
      const state = stateOf(runId);
      if (!state) {
        throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      }
      if (state.terminal) return { cancelled: true, alreadyTerminal: true };
      state.phase = 'cancelling';
      try {
        state.child?.stdin.write(encodeMessage(makeMessage({
          type: 'run.cancel', runId, payload: {},
        })));
      } catch { /* 管道可能已断 */ }
      try { state.child?.kill('SIGTERM'); } catch { /* 已退出 */ }
      return { cancelled: true };
    },

    async getResult({ runId } = {}) {
      const state = stateOf(runId);
      if (!state) {
        throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      }
      if (!state.terminal) {
        return { status: state.phase, result: null, ready: false };
      }
      return {
        status: state.terminal.status,
        result: state.terminal.result,
        error: state.terminal.error,
        ready: true,
      };
    },

    async inspectRun({ runId } = {}) {
      const state = stateOf(runId);
      if (!state) return { exists: false };
      return {
        exists: true,
        phase: state.phase,
        startedAt: state.startedAt ?? null,
        readyAt: state.readyAt ?? null,
        terminal: state.terminal,
        lastStderr: state.lastStderr ?? null,
        runtimeKind: 'docker-container',
      };
    },

    async streamEvents({ runId } = {}) {
      const state = stateOf(runId);
      if (!state) return [];
      const out = [];
      if (state.readyAt) out.push({ type: 'ready', at: state.readyAt });
      if (state.terminal) {
        out.push({ type: state.terminal.status, at: state.terminal.at, error: state.terminal.error });
      }
      return out;
    },

    async collectArtifacts({ runId } = {}) {
      const collected = workspaces.collectArtifacts(runId);
      return collected.artifacts.map((a) => ({
        kind: 'worker-output',
        mediaType: 'application/octet-stream',
        sha256: a.sha256,
        size: a.size,
        storageRef: a.absolutePath,
        relativePath: a.relativePath,
      }));
    },

    async estimateCost() {
      return { kind: 'container', estimatedUsd: 0, note: '本阶段不接真实模型，无模型费用' };
    },

    async close() {
      for (const state of runs.values()) {
        try { state.child?.kill('SIGTERM'); } catch { /* 已退出 */ }
      }
      runs.clear();
    },

    /** 供测试/Recovery 使用。 */
    __stateForTests(runId) { return stateOf(runId); },
    __workspaceManager() { return workspaces; },
    __launcher() { return containerLauncher; },
  };
}

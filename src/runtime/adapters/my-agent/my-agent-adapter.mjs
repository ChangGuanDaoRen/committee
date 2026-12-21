// MyAgent Runtime Adapter（POC-04）。
//
// 实现 RuntimeAdapter 合同，底层是「独立 Worker 进程 + 直接调用 my-agent runCoordinator」。
//
// 关键决策（对应任务书 §8.1）：
// - 不使用 createHostService()：它会自动创建 ChildRunManager 并注入 child_run 工具。
// - 不使用 createRuntime()：它会加载 my-agent 全套原生工具与 MCP。
// - 直接在 Worker 里调用 runCoordinator({ runtime: { tools: [proxyTool] }, childRunManager: null })。
//
// 能力诚实声明：
// - resume: false —— 第一版无法安全恢复「已派发但未确认」的模型请求，
//   不能用「重新发一次模型请求」冒充恢复。
// - 其余能力按实际实现声明。

import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeError, RUNTIME_ERROR } from '../../contracts.mjs';
import { attestMyAgent } from './my-agent-identity.mjs';
import { spawnBridgeWorker } from '../../bridge/bridge-client.mjs';

export const MY_AGENT_ADAPTER_ID = 'my-agent';
export const MY_AGENT_ADAPTER_VERSION = '1.0.0';

/**
 * 创建 my-agent Adapter。
 *
 * @param {object} options
 * @param {string} options.myAgentRoot my-agent 仓库根目录
 * @param {string} options.runRoot Committee 管理的运行目录根
 * @param {object} options.modelConfig { baseUrl, model, apiKey, maxTokens }
 * @param {function} [options.onToolRequest] 工具请求处理器（由 Runtime Service 注入）
 * @param {number} [options.handshakeTimeoutMs=15000]
 */
export function createMyAgentRuntimeAdapter({
  myAgentRoot,
  runRoot,
  modelConfig,
  onToolRequest = null,
  handshakeTimeoutMs = 15000,
} = {}) {
  let attestation = null;
  const runs = new Map();
  let closed = false;
  let sequenceCounter = 0;

  function ensureRun(runId) {
    const run = runs.get(runId);
    if (!run) {
      throw new RuntimeError(`my-agent Adapter 不认识该 Run：${runId}`, {
        code: RUNTIME_ERROR.RUN_NOT_FOUND, details: { runId },
      });
    }
    return run;
  }

  function pushEvent(runId, kind, payload = {}, status = null) {
    sequenceCounter += 1;
    const run = runs.get(runId);
    const event = Object.freeze({
      eventId: `maev-${crypto.randomBytes(8).toString('hex')}`,
      kind,
      status,
      sequence: sequenceCounter,
      occurredAt: new Date().toISOString(),
      runId,
      externalRunId: run?.externalRunId ?? null,
      payload,
    });
    run?.events.push(event);
    return event;
  }

  return {
    describeCapabilities() {
      return {
        adapterId: MY_AGENT_ADAPTER_ID,
        adapterVersion: MY_AGENT_ADAPTER_VERSION,
        runtimeName: 'my-agent',
        runtimeVersion: attestation?.packageVersion ?? 'unknown',
        protocolVersion: 1,
        capabilities: {
          textGeneration: true,
          streaming: true,
          cancellation: true,
          // 第一版不支持 Resume：不能把「重发模型请求」伪装成恢复
          resume: false,
          inspect: true,
          artifactCollection: true,
          costReporting: 'unknown',
          gatewayProxyOnly: true,
          nativeTools: false,
          directFileAccessTools: false,
          directProcessExecution: false,
          mcpTools: false,
          networkTools: false,
        },
      };
    },

    async attestIdentity() {
      attestation = attestMyAgent({ root: myAgentRoot });
      return attestation;
    },

    /** 同步版本：供 openCommittee 在构造期做 fail-closed 核验。 */
    attestIdentitySync() {
      attestation = attestMyAgent({ root: myAgentRoot });
      return attestation;
    },

    /** 只校验，不启动进程、不调模型。 */
    async prepare(invocationContext) {
      if (closed) {
        throw new RuntimeError('Adapter 已关闭', { code: RUNTIME_ERROR.PREPARE_FAILED });
      }
      if (!attestation) attestation = attestMyAgent({ root: myAgentRoot });
      if (!invocationContext?.runId) {
        throw new RuntimeError('prepare 需要 InvocationContext.runId', { code: RUNTIME_ERROR.PREPARE_FAILED });
      }
      if (!modelConfig?.baseUrl || !modelConfig?.model) {
        throw new RuntimeError('缺少 modelConfig（baseUrl / model）', { code: RUNTIME_ERROR.PREPARE_FAILED });
      }
      return { ok: true, adapterId: MY_AGENT_ADAPTER_ID, runtimeVersion: attestation.packageVersion };
    },

    async startRun({ runId, text, invocationContext, proof, metadata }) {
      if (closed) {
        throw new RuntimeError('Adapter 已关闭', { code: RUNTIME_ERROR.START_FAILED });
      }
      const existing = runs.get(runId);
      if (existing) {
        return { accepted: true, replay: true, runId, externalRunId: existing.externalRunId, status: existing.status };
      }

      // 每个 Run 一个独立运行目录，绝不复用 my-agent 既有成员目录
      const runDir = path.join(runRoot, runId);
      fs.mkdirSync(runDir, { recursive: true });

      // Windows 上不能用 URL.pathname（会得到 /C:/... 带盘符前缀的形式），
      // 必须用 fileURLToPath 才能得到真实路径。
      const workerFile = fileURLToPath(new URL('../../bridge/worker.mjs', import.meta.url));

      const externalRunId = `myagent-run-${crypto.randomBytes(6).toString('hex')}`;
      const record = {
        runId,
        externalRunId,
        status: 'accepted',
        events: [],
        result: null,
        bridge: null,
        toolCalls: [],
        runDir,
      };
      runs.set(runId, record);

      const bridge = spawnBridgeWorker({
        workerPath: workerFile,
        cwd: runDir,
        myAgentRoot,
        handshakeTimeoutMs,
        onEvent: (msg) => {
          if (msg.type === 'run.completed') {
            record.status = 'completed';
            record.result = msg.payload?.result ?? null;
            pushEvent(runId, 'completed', { result: record.result }, 'completed');
          } else if (msg.type === 'run.failed') {
            record.status = 'failed';
            pushEvent(runId, 'failed', {
              errorCode: msg.payload?.errorCode ?? 'MY_AGENT_RUN_FAILED',
              detail: msg.payload?.message ?? null,
            }, 'failed');
          } else if (msg.type === 'run.cancelled') {
            record.status = 'cancelled';
            pushEvent(runId, 'cancelled', {}, 'cancelled');
          } else if (msg.type === 'run.event') {
            pushEvent(runId, msg.payload?.kind ?? 'progress', { status: msg.payload?.status ?? null });
          }
        },
        onToolRequest: async (msg) => {
          // Worker 自报的身份字段一律不信；只用 runId + proof + Parent 保存的上下文
          const payload = msg.payload ?? {};
          record.toolCalls.push({ toolId: payload.toolId, at: new Date().toISOString() });
          pushEvent(runId, 'tool_requested', { toolId: payload.toolId });

          if (payload.proof !== proof) {
            return { ok: false, error: 'Run Proof 不匹配', reasonCodes: [RUNTIME_ERROR.PROOF_INVALID] };
          }
          if (typeof onToolRequest !== 'function') {
            return { ok: false, error: '未配置工具代理', reasonCodes: ['PROXY_NOT_CONFIGURED'] };
          }
          const outcome = await onToolRequest({
            runId,
            toolId: payload.toolId,
            args: payload.args,
            resource: payload.resource,
          });
          pushEvent(runId, 'tool_completed', {
            toolId: payload.toolId,
            ok: outcome?.ok === true,
            reasonCodes: outcome?.reasonCodes ?? [],
          });
          return outcome;
        },
      });

      record.bridge = bridge;
      pushEvent(runId, 'accepted', { externalRunId }, 'accepted');

      try {
        await bridge.handshake();
      } catch (error) {
        record.status = 'failed';
        pushEvent(runId, 'failed', { errorCode: 'BRIDGE_HANDSHAKE_FAILED' }, 'failed');
        throw new RuntimeError(`Worker 握手失败：${error?.message ?? error}`, {
          code: RUNTIME_ERROR.BRIDGE_TIMEOUT, details: { runId }, cause: error,
        });
      }

      try {
        await bridge.startRun({
          runId,
          text,
          proof,
          invocationContext,
          modelConfig,
          memberDir: runDir,
          sessionId: `sess-${runId}`,
        });
      } catch (error) {
        record.status = 'outcome_unknown';
        pushEvent(runId, 'outcome_unknown', { reason: 'start dispatch uncertain' }, 'outcome_unknown');
        throw new RuntimeError('派发结果未知', {
          code: RUNTIME_ERROR.OUTCOME_UNKNOWN, details: { runId }, cause: error,
        });
      }

      pushEvent(runId, 'started', {}, 'running');
      record.status = 'running';

      // 等待终态（不阻塞太久：Parent 侧 Runtime Service 会轮询事件）
      try {
        const terminal = await bridge.waitForTerminal(metadata?.timeoutMs ?? 60000);
        if (terminal && terminal.code !== undefined) {
          // Worker 进程退出但没给终态事件：结果未知，不猜
          if (record.status === 'running') {
            record.status = 'outcome_unknown';
            pushEvent(runId, 'outcome_unknown', { reason: `worker exited code=${terminal.code}` }, 'outcome_unknown');
          }
        }
      } catch (error) {
        // 超时：结果未知，不伪造 failed
        if (record.status === 'running') {
          record.status = 'outcome_unknown';
          pushEvent(runId, 'outcome_unknown', { reason: 'terminal wait timeout' }, 'outcome_unknown');
        }
        void error;
      }

      return { accepted: true, runId, externalRunId, status: record.status };
    },

    async resumeRun() {
      // 能力诚实：第一版不支持，不能用重发请求冒充恢复
      throw new RuntimeError(
        'my-agent Adapter 第一版不支持 Resume：无法安全恢复已派发但未确认的模型请求',
        { code: RUNTIME_ERROR.CAPABILITY_UNSUPPORTED, details: { capability: 'resume' } },
      );
    },

    async cancelRun({ runId }) {
      const run = ensureRun(runId);
      if (run.status === 'completed' || run.status === 'failed') {
        return { cancelled: false, runId, status: run.status, reason: 'already terminal' };
      }
      try {
        run.bridge.send({
          protocolVersion: 1,
          messageId: `cancel-${crypto.randomBytes(4).toString('hex')}`,
          type: 'run.cancel',
          runId,
          requestId: null,
          payload: {},
        });
      } catch {
        return { cancelled: false, runId, status: run.status, reason: 'worker unreachable' };
      }
      run.status = 'cancelled';
      pushEvent(runId, 'cancelled', {}, 'cancelled');
      return { cancelled: true, runId, status: 'cancelled' };
    },

    async getResult(runId) {
      const run = ensureRun(runId);
      if (run.status !== 'completed') {
        throw new RuntimeError(`Run 未完成：${run.status}`, {
          code: RUNTIME_ERROR.RUN_STATE_CONFLICT, details: { runId, status: run.status },
        });
      }
      return { runId, result: run.result, externalRunId: run.externalRunId };
    },

    async inspectRun(runId) {
      const run = ensureRun(runId);
      return {
        runId,
        externalRunId: run.externalRunId,
        status: run.status,
        eventCount: run.events.length,
        toolCallCount: run.toolCalls.length,
        hasResult: run.result !== null,
      };
    },

    async streamEvents(runId, { cursor = 0 } = {}) {
      const run = ensureRun(runId);
      return {
        supported: true,
        cursorSupport: true,
        events: run.events.filter((e) => e.sequence > cursor),
        nextCursor: run.events.length > 0 ? run.events[run.events.length - 1].sequence : cursor,
      };
    },

    async collectArtifacts(runId) {
      const run = ensureRun(runId);
      if (run.status !== 'completed' || !run.result) return { artifacts: [] };
      const text = typeof run.result.text === 'string' ? run.result.text : JSON.stringify(run.result);
      return {
        artifacts: [{
          kind: 'result',
          mediaType: 'text/plain',
          content: text,
          classification: 'internal',
        }],
      };
    },

    async estimateCost() {
      return { supported: false, cost: 'unknown' };
    },

    close() {
      closed = true;
      for (const run of runs.values()) {
        try { run.bridge?.kill(); } catch { /* 忽略 */ }
      }
      runs.clear();
    },

    // ---- 测试辅助 ----
    __runsForTests() { return runs; },
    __attestationForTests() { return attestation; },
  };
}

// Fake Runtime Adapter（POC-04）。
//
// 用途：
// 1. 作为 RuntimeAdapter 合同的完整参考实现（含 resume，这是 my-agent 第一版做不到的）。
// 2. 让 Runtime Service / Run Store / Outbox / 状态机可以在不启动真实子进程的情况下被测试。
//
// 不产生任何真实副作用：不碰文件系统、不起进程、不发网络请求。

import crypto from 'node:crypto';
import { RuntimeError, RUNTIME_ERROR } from '../contracts.mjs';

export const FAKE_ADAPTER_ID = 'fake';
export const FAKE_ADAPTER_VERSION = '1.0.0';

/**
 * 创建 Fake Adapter。
 *
 * @param {object} [options]
 * @param {number} [options.stepDelayMs=0] 每步模拟耗时
 * @param {object} [options.faults] 故障注入：{ start, cancel, crash, outcomeUnknown }
 */
export function createFakeRuntimeAdapter({
  stepDelayMs = 0,
  faults = {},
  now = () => Date.now(),
} = {}) {
  /** runId → { status, events, result, externalRunId, workerId, toolCalls } */
  const runs = new Map();
  let sequenceCounter = 0;
  let closed = false;

  function delay() {
    if (stepDelayMs <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, stepDelayMs));
  }

  function ensureRun(runId) {
    const run = runs.get(runId);
    if (!run) {
      throw new RuntimeError(`Fake Adapter 不认识该 Run：${runId}`, {
        code: RUNTIME_ERROR.RUN_NOT_FOUND, details: { runId },
      });
    }
    return run;
  }

  function pushEvent(runId, kind, payload = {}, status = null) {
    sequenceCounter += 1;
    const run = runs.get(runId);
    const event = Object.freeze({
      eventId: `fakeev-${crypto.randomBytes(8).toString('hex')}`,
      kind,
      status,
      sequence: sequenceCounter,
      occurredAt: new Date(now()).toISOString(),
      runId,
      externalRunId: run?.externalRunId ?? null,
      payload,
    });
    run?.events.push(event);
    return event;
  }

  return {
    // ---- 合同必需方法 ----

    describeCapabilities() {
      return {
        adapterId: FAKE_ADAPTER_ID,
        adapterVersion: FAKE_ADAPTER_VERSION,
        runtimeName: 'fake-runtime',
        runtimeVersion: '1.0.0',
        protocolVersion: 1,
        capabilities: {
          textGeneration: true,
          streaming: true,
          cancellation: true,
          resume: true,           // Fake 完整实现 Resume，作为合同参考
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
      return {
        adapterId: FAKE_ADAPTER_ID,
        adapterVersion: FAKE_ADAPTER_VERSION,
        runtimeName: 'fake-runtime',
        runtimeVersion: '1.0.0',
        identityKind: 'synthetic',
        fingerprint: 'fake-synthetic-identity',
      };
    },

    /** 只校验参数，不产生任何执行副作用。 */
    async prepare(invocationContext) {
      if (!invocationContext || typeof invocationContext !== 'object') {
        throw new RuntimeError('prepare 需要 InvocationContext', { code: RUNTIME_ERROR.PREPARE_FAILED });
      }
      if (faults.prepare) {
        throw new RuntimeError('Fake prepare 故障注入', { code: RUNTIME_ERROR.PREPARE_FAILED });
      }
      return { ok: true, adapterId: FAKE_ADAPTER_ID, preparedAt: new Date(now()).toISOString() };
    },

    /** 幂等启动：同 runId 重复调用返回既有状态。 */
    async startRun(request) {
      const { runId, text, invocationContext, proof } = request ?? {};
      if (typeof runId !== 'string' || runId === '') {
        throw new RuntimeError('startRun 需要 runId', { code: RUNTIME_ERROR.START_FAILED });
      }
      if (faults.start) {
        throw new RuntimeError('Fake startRun 故障注入', { code: RUNTIME_ERROR.START_FAILED });
      }

      const existing = runs.get(runId);
      if (existing) {
        // 幂等：不重复启动
        return {
          accepted: true,
          replay: true,
          runId,
          externalRunId: existing.externalRunId,
          status: existing.status,
        };
      }

      const externalRunId = `fake-run-${crypto.randomBytes(6).toString('hex')}`;
      runs.set(runId, {
        runId,
        externalRunId,
        status: 'accepted',
        events: [],
        result: null,
        workerId: null,
        toolCalls: [],
        invocationContext,
        proof,
        text,
      });

      pushEvent(runId, 'accepted', { externalRunId }, 'accepted');

      // 模拟崩溃：接受后立即进入未知状态
      if (faults.crash) {
        runs.get(runId).status = 'outcome_unknown';
        pushEvent(runId, 'outcome_unknown', { reason: 'simulated crash' }, 'outcome_unknown');
        return { accepted: true, runId, externalRunId, status: 'outcome_unknown' };
      }

      await delay();
      runs.get(runId).status = 'running';
      pushEvent(runId, 'started', {}, 'running');

      if (faults.outcomeUnknown) {
        runs.get(runId).status = 'outcome_unknown';
        pushEvent(runId, 'outcome_unknown', { reason: 'simulated unknown outcome' }, 'outcome_unknown');
        return { accepted: true, runId, externalRunId, status: 'outcome_unknown' };
      }

      // 模拟一次工具调用请求（由 Parent 的 Gateway 处理）
      if (faults.requestTool) {
        pushEvent(runId, 'tool_requested', { toolId: faults.requestTool, args: faults.requestToolArgs ?? {} }, 'running');
      }

      await delay();
      runs.get(runId).status = 'completed';
      runs.get(runId).result = {
        text: `fake result for: ${String(text ?? '').slice(0, 100)}`,
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      };
      pushEvent(runId, 'completed', { result: runs.get(runId).result }, 'completed');

      return { accepted: true, runId, externalRunId, status: 'completed' };
    },

    /** Resume：Fake 完整支持，用于证明合同可被完整实现。 */
    async resumeRun(request) {
      const { runId } = request ?? {};
      const run = ensureRun(runId);
      if (run.status === 'completed') {
        return { resumed: false, runId, status: 'completed', reason: 'already completed' };
      }
      run.status = 'running';
      pushEvent(runId, 'resumed', {}, 'running');
      await delay();
      run.status = 'completed';
      run.result = { text: 'fake resumed result', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
      pushEvent(runId, 'completed', { result: run.result }, 'completed');
      return { resumed: true, runId, status: 'completed' };
    },

    async cancelRun(request) {
      const { runId } = request ?? {};
      const run = ensureRun(runId);
      if (faults.cancel) {
        // 取消无法确认 → 上层必须进 cancelling / outcome_unknown
        run.status = 'cancelling';
        pushEvent(runId, 'waiting', { reason: 'cancel unconfirmed' }, 'cancelling');
        return { cancelled: false, runId, status: 'cancelling', reason: 'cancel unconfirmed' };
      }
      if (run.status === 'completed') {
        return { cancelled: false, runId, status: 'completed', reason: 'already completed' };
      }
      run.status = 'cancelled';
      pushEvent(runId, 'cancelled', {}, 'cancelled');
      return { cancelled: true, runId, status: 'cancelled' };
    },

    async getResult(runId) {
      const run = ensureRun(runId);
      if (run.status !== 'completed') {
        throw new RuntimeError(`Run 未完成，没有结果：${run.status}`, {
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
      if (run.status !== 'completed') return { artifacts: [] };
      return {
        artifacts: [{
          kind: 'result',
          mediaType: 'text/plain',
          content: run.result.text,
          classification: 'internal',
        }],
      };
    },

    async estimateCost() {
      // 没有可核验价格时不猜
      return { supported: false, cost: 'unknown' };
    },

    close() {
      closed = true;
      runs.clear();
    },

    // ---- 测试辅助 ----

    __isClosedForTests() { return closed; },
    __runsForTests() { return runs; },
    __simulateDisconnectForTests(runId) {
      const run = ensureRun(runId);
      run.status = 'outcome_unknown';
      pushEvent(runId, 'outcome_unknown', { reason: 'simulated disconnect' }, 'outcome_unknown');
      return run.status;
    },
    __recordToolCallForTests(runId, call) {
      const run = ensureRun(runId);
      run.toolCalls.push(call);
      return run.toolCalls.length;
    },
    __toolCallCountForTests(runId) {
      return ensureRun(runId).toolCalls.length;
    },
  };
}

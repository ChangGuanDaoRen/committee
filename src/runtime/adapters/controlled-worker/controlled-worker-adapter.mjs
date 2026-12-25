// Controlled Worker Runtime Adapter（POC-12.1）。
//
// 生命周期所有权：
//   - Sandbox Provider 创建并持有 Launcher 进程；
//   - Adapter 把该进程的 stdio 交给 Bridge（existingChild），不再二次 spawn；
//   - 每个 Run 一个 RunExecutionControl（AbortController/deadline/活跃请求/清理）。
//
// 不提供普通子进程降级路径：Sandbox 证据无效 → 直接拒绝启动。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnBridgeWorker } from '../../bridge/bridge-client.mjs';
import { RunExecutionControl } from '../../execution/run-execution-control.mjs';
import { RuntimeError, RUNTIME_ERROR } from '../../contracts.mjs';

export const CONTROLLED_WORKER_ADAPTER_ID = 'controlled-worker';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown']);
const TRUSTED_TOOL_ARG_KEYS = new Set([
  'principalId', 'membershipId', 'committeeId', 'mandateIds', 'workId', 'runId',
  'actorContext', 'proof', 'resource', 'sourceScope', 'allowedSourceIds',
  'allowedToolIds', 'authorization', 'budget', 'endpoint', 'baseURL', 'apiKey',
]);

export function controlledWorkerManifest({ providerId = 'fake-model' } = {}) {
  return {
    adapterId: CONTROLLED_WORKER_ADAPTER_ID,
    adapterVersion: '1.1.0',
    runtimeName: 'controlled-worker',
    runtimeVersion: '1.1.0',
    protocolVersion: 1,
    displayName: 'Committee Controlled Worker (Windows AppContainer)',
    runtimeKind: 'windows-appcontainer',
    capabilities: {
      textGeneration: true, streaming: false, cancellation: true, resume: false,
      inspect: true, artifactCollection: true, costReporting: 'unknown', toolProxy: true,
      gatewayProxyOnly: true, nativeTools: false, directFileAccessTools: false,
      directProcessExecution: false, mcpTools: false, networkTools: false,
      sandboxRequired: true, modelBrokerRequired: true, defaultProviderId: providerId,
    },
  };
}

export function createControlledWorkerAdapter({
  sandboxProvider, modelBroker, onToolRequest = null, providerId = 'fake-model',
  budget = null, timeoutMs = 120000, now = () => Date.now(),
  onAgentEvent = null, onToolReconcile = null,
} = {}) {
  if (!sandboxProvider) throw new RuntimeError('Controlled Worker 需要 sandboxProvider', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  if (!modelBroker) throw new RuntimeError('Controlled Worker 需要 modelBroker', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  const runs = new Map();
  let closed = false;

  function runIdOf(value) { return typeof value === 'string' ? value : value?.runId; }

  function recordEvent(record, kind, payload = {}, status = null) {
    record.events.push({
      kind, payload, ...(status ? { status } : {}),
      sequence: record.events.length + 1, at: new Date(now()).toISOString(),
    });
  }

  function trustedToolArgs(record, rawArgs) {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      throw new RuntimeError('工具参数必须是对象', { code: 'TOOL_ARGS_INVALID' });
    }
    for (const key of Object.keys(rawArgs)) {
      if (TRUSTED_TOOL_ARG_KEYS.has(key)) {
        throw new RuntimeError(`工具参数不允许字段 ${key}（可信上下文由 Parent 决定）`, {
          code: 'TOOL_TRUSTED_FIELD_FORBIDDEN', details: { key },
        });
      }
    }
    return { ...rawArgs, committeeId: record.invocationContext?.committeeId ?? null };
  }

  function handleProtocolViolation(record, violation) {
    if (!record || TERMINAL.has(record.status)) return;
    recordEvent(record, 'protocol_violation', violation);
    record.status = 'outcome_unknown';
    record.control.requestCancel('protocol_violation');
    recordEvent(record, 'outcome_unknown', { errorCode: 'BRIDGE_PROTOCOL_VIOLATION', ...violation }, 'outcome_unknown');
    try { record.bridge?.kill(); } catch { /* ignore */ }
  }

  function handleWorkerEvent(record, msg) {
    if (msg.type === 'run.completed') {
      record.status = 'completed';
      record.result = msg.payload?.result ?? null;
      record.artifacts = Array.isArray(msg.payload?.artifacts) ? msg.payload.artifacts : [];
      recordEvent(record, 'completed', { result: record.result }, 'completed');
    } else if (msg.type === 'run.failed') {
      const code = String(msg.payload?.errorCode ?? '');
      const uncertain = msg.payload?.outcomeUnknown === true || [
        'MODEL_TIMEOUT', 'AGENT_MODEL_TIMEOUT', 'MODEL_PROVIDER_ERROR', 'MODEL_RESPONSE_TOO_LARGE',
        'WORKER_REQUEST_TIMEOUT', 'BRIDGE_TIMEOUT', 'RUN_DEADLINE_EXCEEDED',
        'AGENT_TOOL_OUTCOME_UNKNOWN', 'TOOL_OUTCOME_UNKNOWN',
      ].includes(code);
      record.status = uncertain ? 'outcome_unknown' : 'failed';
      record.error = msg.payload ?? {};
      recordEvent(record, uncertain ? 'outcome_unknown' : 'failed', record.error, record.status);
    } else if (msg.type === 'run.cancelled') {
      record.status = 'cancelled';
      recordEvent(record, 'cancelled', msg.payload ?? {}, 'cancelled');
    } else if (msg.type === 'run.event') {
      recordEvent(record, msg.payload?.kind ?? 'progress', msg.payload ?? {});
    }
  }

  async function handleToolRequest(record, msg) {
    const payload = msg.payload ?? {};
    // Proof 不再由 Worker 携带：Parent 按 runId 绑定自己的 Run 上下文并重新授权。
    if (record.status !== 'running' && record.status !== 'accepted') {
      return { ok: false, error: `Run 状态不允许工具调用：${record.status}`, reasonCodes: ['RUN_NOT_ACTIVE'] };
    }
    if (typeof onToolRequest !== 'function') {
      return { ok: false, error: '未配置工具代理', reasonCodes: ['PROXY_NOT_CONFIGURED'] };
    }
    const requestId = String(payload.requestId ?? msg.requestId ?? '');
    const maxToolInvocations = Number(record.budget?.maxToolInvocations ?? 32);
    record.toolAttempts = (record.toolAttempts ?? 0) + 1;
    if (record.toolAttempts > maxToolInvocations) {
      recordEvent(record, 'tool_budget_exceeded', { maxToolInvocations, attempt: record.toolAttempts });
      return { ok: false, error: `工具调用次数超过预算 ${maxToolInvocations}`, reasonCodes: ['TOOL_BUDGET_EXCEEDED'] };
    }
    let untrack;
    try {
      untrack = record.control.beginToolRequest(requestId, { cancellable: payload.cancellable !== false });
      const args = trustedToolArgs(record, payload.args);
      const result = await onToolRequest({
        runId: record.runId, toolId: payload.toolId, args,
        toolCallId: payload.toolCallId ?? null,
        signal: untrack.signal,
        resource: record.invocationContext?.committeeId
          ? { type: 'committee', id: record.invocationContext.committeeId } : null,
      });
      recordEvent(record, 'tool_completed', {
        toolId: payload.toolId, toolCallId: payload.toolCallId ?? null,
        invocationId: result?.invocationId ?? null, outcome: result?.outcome ?? null,
        ok: result?.ok === true, reasonCodes: result?.reasonCodes ?? [],
      });
      untrack(result?.ok === true ? 'completed' : 'denied');
      return result;
    } catch (error) {
      untrack?.('unknown');
      recordEvent(record, 'tool_error', { toolId: payload.toolId, error: String(error?.message ?? error).slice(0, 200) });
      return { ok: false, error: String(error?.message ?? error).slice(0, 300), reasonCodes: [error?.code ?? 'PROXY_FAILED'] };
    }
  }

  async function handleCheckpointRequest(record, msg) {
    const checkpoint = msg.payload?.checkpoint ?? null;
    if (!checkpoint) return { ok: false, errorCode: 'CHECKPOINT_INVALID' };
    if (typeof onAgentEvent !== 'function') return { ok: true, persisted: false };
    try {
      onAgentEvent({ runId: record.runId, sessionId: checkpoint.sessionId ?? null, checkpoint });
      return { ok: true };
    } catch (error) {
      return { ok: false, errorCode: error?.code ?? 'CHECKPOINT_PERSIST_FAILED', message: String(error?.message ?? error).slice(0, 200) };
    }
  }

  async function handleToolReconcile(record, msg) {
    if (typeof onToolReconcile !== 'function') return { state: 'not_found' };
    const p = msg.payload ?? {};
    return onToolReconcile({ runId: record.runId, toolCallId: p.toolCallId ?? null, invocationId: p.invocationId ?? null, toolId: p.toolId ?? null });
  }

  async function handleModelRequest(record, msg) {
    const requestId = String(msg.payload?.requestId ?? msg.requestId ?? '');
    const untrack = record.control.trackModel(requestId);
    try {
      const result = await modelBroker.handleRequest({
        runId: record.runId, payload: msg.payload ?? {}, budget: record.budget,
        signal: record.control.signal,
      });
      untrack();
      return result;
    } catch (error) {
      untrack();
      return { ok: false, errorCode: error?.code ?? 'MODEL_BROKER_ERROR', message: String(error?.message ?? error).slice(0, 300) };
    }
  }

  return {
    adapterId: CONTROLLED_WORKER_ADAPTER_ID,
    adapterVersion: '1.1.0',
    describeCapabilities() { return controlledWorkerManifest({ providerId }); },

    async attestIdentity() {
      const isolation = await sandboxProvider.verifyIsolation();
      return {
        adapterId: CONTROLLED_WORKER_ADAPTER_ID, adapterVersion: '1.1.0',
        identityKind: sandboxProvider.providerId === 'process-sandbox' ? 'process-sandbox-test-only' : 'windows-appcontainer', sandboxProviderId: sandboxProvider.providerId,
        sandboxVerified: isolation.verified === true,
      };
    },

    async prepare(invocationContext) {
      if (closed) throw new RuntimeError('Adapter 已关闭', { code: RUNTIME_ERROR.START_FAILED });
      if (!invocationContext || typeof invocationContext.runId !== 'string') {
        throw new RuntimeError('prepare 缺少 invocationContext.runId', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
      }
      const isolation = await sandboxProvider.verifyIsolation();
      if (!isolation.verified) {
        throw new RuntimeError(`Sandbox 未通过验证，拒绝 prepare：${isolation.note ?? isolation.evidenceStatus ?? ''}`, {
          code: RUNTIME_ERROR.SANDBOX_UNAVAILABLE,
        });
      }
      return { prepared: true, runId: invocationContext.runId, sandboxProviderId: sandboxProvider.providerId };
    },

    async startRun({ runId, text, invocationContext, proof, metadata } = {}) {
      if (closed) throw new RuntimeError('Adapter 已关闭', { code: RUNTIME_ERROR.START_FAILED });
      const existing = runs.get(runId);
      if (existing) return { accepted: true, replay: true, runId, externalRunId: existing.externalRunId, status: existing.status };

      const isolation = await sandboxProvider.verifyIsolation();
      if (!isolation.verified) {
        throw new RuntimeError(`Sandbox 证据无效，禁止启动（不降级普通进程）：${isolation.note ?? ''}`, {
          code: RUNTIME_ERROR.SANDBOX_UNAVAILABLE,
          details: { evidenceStatus: isolation.evidenceStatus, checks: isolation.checks },
        });
      }

      const deadlineAt = Number.isFinite(metadata?.deadlineAt) ? metadata.deadlineAt : now() + timeoutMs;
      const control = new RunExecutionControl({ runId, deadlineAt, now });
      const prepared = await sandboxProvider.prepareSandbox({
        runId, resourceLimits: { memoryMb: 256, cpus: 1, pidsLimit: 16 },
        nonce: crypto.randomBytes(16).toString('hex'),
      });
      const sandboxId = prepared.sandboxId;
      control.sandboxId = sandboxId;
      const externalRunId = `cw-run-${crypto.randomBytes(6).toString('hex')}`;
      const record = {
        runId, externalRunId, sandboxId, status: 'accepted', events: [], result: null, error: null,
        artifacts: [], bridge: null, proof, control, invocationContext: { ...(invocationContext ?? {}) },
        startedAt: now(), workspace: prepared.workspace, budget, cleanup: null, launchContext: metadata?.agentContext ?? null,
      };
      runs.set(runId, record);
      recordEvent(record, 'accepted', { externalRunId }, 'accepted');

      let bridge;
      try {
        if (typeof sandboxProvider.startSandbox === 'function') {
          const started = await sandboxProvider.startSandbox({ sandboxId, timeoutMs: 15000 });
          control.launcherProcess = started.process ?? null;
          control.workerPid = started.pid ?? null;
          control.appContainerSid = started.appContainerSid ?? null;
          bridge = spawnBridgeWorker({
            existingChild: started.process,
            cwd: prepared.workspace,
            workerPath: path.join(prepared.workspace, 'worker.mjs'),
            handshakeTimeoutMs: 15000,
            onEvent: (msg) => handleWorkerEvent(record, msg),
            onToolRequest: (msg) => handleToolRequest(record, msg),
            onModelRequest: (msg) => handleModelRequest(record, msg),
            onCheckpointRequest: (msg) => handleCheckpointRequest(record, msg),
            onToolReconcile: (msg) => handleToolReconcile(record, msg),
            expectedRunId: runId,
            onProtocolViolation: (violation) => handleProtocolViolation(record, violation),
          });
        } else {
          const spec = sandboxProvider.buildLaunchSpec({ sandboxId });
          record.workspace = spec.workspace;
          bridge = spawnBridgeWorker({
            workerPath: path.join(spec.workspace, 'worker.mjs'), cwd: spec.workspace,
            handshakeTimeoutMs: 15000, spawnCommand: spec.command, spawnArgs: spec.args, spawnEnv: spec.env,
            onEvent: (msg) => handleWorkerEvent(record, msg),
            onToolRequest: (msg) => handleToolRequest(record, msg),
            onModelRequest: (msg) => handleModelRequest(record, msg),
            onCheckpointRequest: (msg) => handleCheckpointRequest(record, msg),
            onToolReconcile: (msg) => handleToolReconcile(record, msg),
            expectedRunId: runId,
            onProtocolViolation: (violation) => handleProtocolViolation(record, violation),
          });
        }
      } catch (error) {
        record.status = 'failed';
        recordEvent(record, 'failed', { errorCode: 'SANDBOX_START_FAILED' }, 'failed');
        try { await sandboxProvider.destroySandbox({ sandboxId, retainDiagnostics: true }); } catch { /* ignore */ }
        throw new RuntimeError(`Sandbox 启动失败：${error?.message ?? error}`, {
          code: RUNTIME_ERROR.SANDBOX_UNAVAILABLE, details: { runId }, cause: error,
        });
      }
      record.bridge = bridge;
      control.bridge = bridge;

      try {
        await bridge.handshake();
      } catch (error) {
        record.status = 'failed';
        recordEvent(record, 'failed', { errorCode: 'BRIDGE_HANDSHAKE_FAILED' }, 'failed');
        await this.stop(record);
        await this.finalize(record, { retainDiagnostics: true });
        throw new RuntimeError(`Worker 握手失败：${error?.message ?? error}；stderr=${String(bridge?.state?.stderrTail ?? '').slice(-1000)}`, {
          code: RUNTIME_ERROR.BRIDGE_TIMEOUT, details: { runId, stderrTail: String(bridge?.state?.stderrTail ?? '').slice(-2000) }, cause: error,
        });
      }

      let launcherProof;
      try {
        launcherProof = await sandboxProvider.verifyStartRecord({ sandboxId, timeoutMs: 15000 });
      } catch (error) {
        record.status = 'failed';
        await this.stop(record);
        await this.finalize(record, { retainDiagnostics: true });
        throw new RuntimeError(`Launcher 启动验证失败：${error?.message ?? error}`, {
          code: RUNTIME_ERROR.SANDBOX_UNAVAILABLE, details: { runId }, cause: error,
        });
      }
      record.launcherProof = launcherProof;
      control.workerPid = launcherProof.pid ?? control.workerPid;
      control.appContainerSid = launcherProof.appContainerSid ?? control.appContainerSid;
      control.state = 'running';
      recordEvent(record, 'progress', {
        stage: 'sandbox_verified', appContainerSid: launcherProof.appContainerSid ?? null,
        inJob: launcherProof.inJob === true, workerPid: launcherProof.pid ?? null,
        nonce: launcherProof.nonce ?? null,
      });
      recordEvent(record, 'started', { workerPid: launcherProof.pid ?? null }, 'started');

      try {
        await bridge.startRun({
          runId, text, proof, invocationContext,
          agentContext: metadata?.agentContext ?? null,
          modelConfig: { providerId }, memberDir: prepared.workspace, budget: record.budget,
        });
      } catch (error) {
        record.status = 'outcome_unknown';
        recordEvent(record, 'outcome_unknown', { errorCode: 'BRIDGE_START_UNCERTAIN' }, 'outcome_unknown');
        await this.stop(record);
        await this.finalize(record, { retainDiagnostics: true });
        throw new RuntimeError('Worker 启动结果未知（不自动重试）', {
          code: RUNTIME_ERROR.OUTCOME_UNKNOWN, details: { runId }, cause: error,
        });
      }
      record.status = 'running';
      // 关键：startRun 只负责启动到 Worker Accepted，不等待 Agent Loop 终态。
      record.terminalPromise = this.monitor(record, prepared);
      return {
        accepted: true, runId, externalRunId, status: 'accepted', launcherProof,
        workerPid: launcherProof?.pid ?? null,
      };
    },

    /** 持续观察已 Accepted 的 Run，直到真实终态并完成两阶段清理。 */
    async monitor(record, prepared) {
      const control = record.control;
      const remaining = Math.max(1, Math.min(timeoutMs, control.deadlineAt - now()));
      try {
        await record.bridge.waitForTerminal(remaining, { signal: control.signal });
      } catch {
        if (record.status === 'cancelled') {
          // 取消路径已由 cancelRun 定案，不覆盖。
        } else if (control.cancelled) {
          record.status = 'outcome_unknown';
          recordEvent(record, 'outcome_unknown', { errorCode: 'RUN_CANCELLED_DURING_WAIT' }, 'outcome_unknown');
        } else {
          record.status = 'outcome_unknown';
          recordEvent(record, 'outcome_unknown', { errorCode: 'WORKER_TERMINAL_TIMEOUT' }, 'outcome_unknown');
        }
        control.requestCancel('timeout');
      }
      if (!TERMINAL.has(record.status)) {
        record.status = 'outcome_unknown';
        recordEvent(record, 'outcome_unknown', { errorCode: 'WORKER_EXITED_WITHOUT_TERMINAL' }, 'outcome_unknown');
      }
      const stop = await this.stop(record);
      record.termination = stop;
      control.termination = stop;
      if (record.status === 'cancelled') {
        const term = await this.finalize(record, { retainDiagnostics: false });
        record.cleanup = { ...stop, ...term };
        control.cleanup = record.cleanup;
        control.markTerminal(record.status);
        return { accepted: true, runId: record.runId, externalRunId: record.externalRunId, status: record.status, launcherProof: record.launcherProof, termination: record.cleanup };
      }
      if (!stop.processTerminated || !stop.pidGone || stop.terminationUnknown) {
        record.status = 'outcome_unknown';
        control.state = 'termination_unknown';
        recordEvent(record, 'outcome_unknown', { errorCode: 'PROCESS_TERMINATION_UNKNOWN', ...stop }, 'outcome_unknown');
      } else if (record.status === 'completed') {
        try {
          record.artifacts = collectWorkspaceArtifacts(prepared.workspace, record.artifacts, {
            maxArtifactBytes: record.budget?.maxArtifactBytes,
            maxOutputBytes: record.budget?.maxOutputBytes,
          });
        } catch (error) {
          record.artifacts = [];
          recordEvent(record, 'artifact_error', { error: String(error?.message ?? error).slice(0, 200) });
        }
      }
      const term = await this.finalize(record, { retainDiagnostics: record.status === 'outcome_unknown' });
      record.cleanup = { ...stop, ...term };
      control.cleanup = record.cleanup;
      control.markTerminal(record.status);
      return { accepted: true, runId: record.runId, externalRunId: record.externalRunId, status: record.status, launcherProof: record.launcherProof, termination: record.cleanup };
    },

    /** 等待 Adapter 内部 monitor 完成（不用于 Supervisor 的快速派发）。 */
    async waitForTerminal(runIdOrObject) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      if (!record.terminalPromise) return { runId, status: record.status };
      return record.terminalPromise;
    },

    /** 供 Supervisor/对账读取的持久化外观。 */
    async inspectRunStatus(runIdOrObject) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) return { runId, observable: false, status: null };
      return {
        runId, observable: true, status: record.status, externalRunId: record.externalRunId,
        sandboxId: record.sandboxId, workerPid: record.control?.workerPid ?? null,
        cancellation: record.control?.snapshot?.()?.cancellationState ?? null,
      };
    },

    /** 阶段 A：停止 Bridge + 进程树，保留 Workspace/Proof/所有权。 */    /** 阶段 A：停止 Bridge + 进程树，保留 Workspace/Proof/所有权。 */
    async stop(record) {
      if (record.stopPromise) return record.stopPromise;
      record.stopPromise = (async () => {
      const control = record.control;
      if (['accepted', 'running', 'waiting', 'cancelling'].includes(record.status)) control.requestCancel('terminate');
      let shutdown = null;
      try { shutdown = await record.bridge?.shutdown(5000); } catch { /* ignore */ }
      if (typeof sandboxProvider.stopSandbox === 'function') {
        try {
          const stop = await sandboxProvider.stopSandbox({ sandboxId: record.sandboxId, timeoutMs: 10000 });
          return { ...stop, shutdown };
        } catch (error) {
          return { processTerminated: false, pidGone: false, terminationUnknown: true,
            shutdown, error: String(error?.message ?? error).slice(0, 200) };
        }
      }
      // Fake Provider 兼容路径：没有进程句柄时由 Bridge shutdown 证明
      return { processTerminated: true, pidGone: true, terminationUnknown: false, shutdown, fakeProvider: true };
      })();
      return record.stopPromise;
    },

    /** 阶段 B：清理 Workspace/Proof；进程终止未确认时不得销毁所有权。 */
    async finalize(record, { retainDiagnostics = false } = {}) {
      if (record.finalizePromise) return record.finalizePromise;
      record.finalizePromise = (async () => {
      try {
        return await sandboxProvider.destroySandbox({ sandboxId: record.sandboxId, retainDiagnostics });
      } catch (error) {
        return { destroyed: false, workspaceRemoved: false, ownershipRetained: true,
          terminationUnknown: true, error: String(error?.message ?? error).slice(0, 200) };
      }
      })();
      return record.finalizePromise;
    },

    async cancelRun({ runId } = {}) {
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      if (record.cancelPromise) return record.cancelPromise;
      if (TERMINAL.has(record.status) && record.status !== 'outcome_unknown') {
        return { cancelled: record.status === 'cancelled', status: record.status, alreadyTerminal: true };
      }
      record.cancelPromise = (async () => {
        const control = record.control;
        control.requestCancel('user');
        record.status = 'cancelling';
        recordEvent(record, 'progress', { stage: 'cancel_requested' });
        const cancelledPromise = record.bridge?.waitFor('run.cancelled', 5000).catch(() => null) ?? Promise.resolve(null);
        try {
          record.bridge?.send({
            protocolVersion: 1, messageId: `cancel-${crypto.randomBytes(6).toString('hex')}`,
            requestId: null, runId, type: 'run.cancel', payload: { reason: 'user' },
          });
        } catch { /* bridge may be gone */ }
        const msg = await cancelledPromise;
        control.markWorkerAcknowledged(msg?.payload ?? {});
        const hostDrained = await control.drainHostRequests(3000);
        const nonCancellable = [...control.activeToolRequests.values()].filter((t) => t.cancellable === false);
        const workerClaim = msg?.payload?.confirmed === true && msg?.payload?.drained === true;
        control.setCancellationState('process_tree_terminating');
        const stop = await this.stop(record);
        if (stop.processTerminated && stop.pidGone && !stop.terminationUnknown) {
          control.setCancellationState('process_tree_terminated');
        }
        const terminationKnown = stop.processTerminated && stop.pidGone && !stop.terminationUnknown;
        const confirmed = hostDrained && nonCancellable.length === 0 && terminationKnown;
        const term = await this.finalize(record, { retainDiagnostics: !confirmed });
        if (!confirmed) {
          record.status = 'outcome_unknown';
          control.setCancellationState('cancellation_unknown');
          recordEvent(record, 'outcome_unknown', {
            errorCode: 'CANCEL_UNCONFIRMED',
            workerClaim, hostDrained, nonCancellableRequestIds: nonCancellable.map((t) => t.requestId),
            terminationKnown, unresolvedRequestIds: msg?.payload?.unresolvedRequestIds ?? [],
          }, 'outcome_unknown');
          return { cancelled: false, status: 'outcome_unknown', confirmed: false, workerClaim, hostDrained, nonCancellableRequestIds: nonCancellable.map((t) => t.requestId), terminationKnown, termination: { ...stop, ...term } };
        }
        control.setCancellationState('cancellation_confirmed');
        record.status = 'cancelled';
        control.markTerminal('cancelled');
        recordEvent(record, 'cancelled', { parentConfirmed: true, workerClaim, hostDrained, terminationKnown }, 'cancelled');
        return { cancelled: true, status: 'cancelled', confirmed: true, termination: { ...stop, ...term } };
      })().finally(() => { record.cancelPromise = null; });
      return record.cancelPromise;
    },

    async getResult(runIdOrObject) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      return { status: record.status, result: record.result, error: record.error, usage: record.usage ?? null };
    },

    async inspectRun(runIdOrObject) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      const sandbox = record.sandboxId
        ? await sandboxProvider.inspectSandbox({ sandboxId: record.sandboxId }).catch(() => null) : null;
      return {
        runId, externalRunId: record.externalRunId, status: record.status,
        sandboxProviderId: sandboxProvider.providerId, sandbox,
        launcherProof: record.launcherProof ?? null, eventCount: record.events.length,
        control: record.control?.snapshot() ?? null, cleanup: record.cleanup,
      };
    },

    async streamEvents(runIdOrObject, { cursor = 0 } = {}) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      const events = record.events.filter((e) => e.sequence > Number(cursor ?? 0));
      return { events: [...events], nextCursor: record.events.at(-1)?.sequence ?? 0 };
    },

    async collectArtifacts(runIdOrObject) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      return { artifacts: record.artifacts.map((a) => ({ ...a, content: a.content ?? '' })) };
    },

    async estimateCost() { return { amount: null, currency: null, confidence: 'unknown', note: 'Fake Provider 无真实计费' }; },

    async close() {
      closed = true;
      for (const record of runs.values()) {
        try {
          const stop = await this.stop(record);
          if (stop.processTerminated && stop.pidGone && !stop.terminationUnknown) await this.finalize(record);
        } catch { /* 保留所有权记录 */ }
      }
      runs.clear();
    },

    __runsForTests() { return runs; },
  };
}

/** 只收集 outputs/ 下普通文件；拒绝符号链接/路径穿越/超限；Parent 重算 hash。 */
export function collectWorkspaceArtifacts(workspace, declared = [], {
  maxArtifactBytes = 8 * 1024 * 1024, maxOutputBytes = 1024 * 1024,
} = {}) {
  const outputsDir = path.join(workspace, 'outputs');
  const out = [];
  if (!fs.existsSync(outputsDir)) return out;
  const declaredNames = new Set((declared ?? []).map((a) => path.basename(String(a.path ?? ''))));
  let total = 0;
  for (const entry of fs.readdirSync(outputsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (declaredNames.size > 0 && !declaredNames.has(entry.name)) continue;
    const full = path.join(outputsDir, entry.name);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    if (stat.size > maxArtifactBytes) continue;
    if (total + stat.size > Math.min(maxArtifactBytes, maxOutputBytes * 8)) break;
    const content = fs.readFileSync(full);
    if (content.length !== stat.size) continue;
    total += content.length;
    out.push({
      path: `outputs/${entry.name}`, kind: 'result',
      mediaType: entry.name.endsWith('.md') ? 'text/markdown' : 'text/plain',
      size: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex'),
      content: content.toString('utf8'),
    });
  }
  return out;
}

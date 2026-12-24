// Controlled Worker Runtime Adapter（POC-12）。
//
// 这是「Windows AppContainer 内的受控 Agent Worker」的 Adapter：
//   - 通过 WindowsAppContainerSandboxProvider 启动 Launcher；
//   - 只用 stdio Bridge 通信（stdout JSONL）；
//   - 模型请求交给 Host Model Broker；
//   - 工具请求交给 Host Tool Proxy（最终走 Tool Gateway）；
//   - 产出只从 Run Workspace 的 outputs/ 收集。
//
// 不提供普通子进程降级路径：Sandbox 证据无效 → 直接拒绝启动。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnBridgeWorker } from '../../bridge/bridge-client.mjs';
import { RuntimeError, RUNTIME_ERROR } from '../../contracts.mjs';

export const CONTROLLED_WORKER_ADAPTER_ID = 'controlled-worker';

export function controlledWorkerManifest({ providerId = 'fake-model' } = {}) {
  return {
    adapterId: CONTROLLED_WORKER_ADAPTER_ID,
    adapterVersion: '1.0.0',
    runtimeName: 'controlled-worker',
    runtimeVersion: '1.0.0',
    protocolVersion: 1,
    displayName: 'Committee Controlled Worker (Windows AppContainer)',
    runtimeKind: 'windows-appcontainer',
    capabilities: {
      textGeneration: true,
      streaming: false,
      cancellation: true,
      resume: false,
      inspect: true,
      artifactCollection: true,
      costReporting: 'unknown',
      toolProxy: true,
      gatewayProxyOnly: true,
      nativeTools: false,
      directFileAccessTools: false,
      directProcessExecution: false,
      mcpTools: false,
      networkTools: false,
      resume: false,
      sandboxRequired: true,
      modelBrokerRequired: true,
      defaultProviderId: providerId,
    },
  };
}

export function createControlledWorkerAdapter({
  sandboxProvider,
  modelBroker,
  onToolRequest = null,
  providerId = 'fake-model',
  budget = null,
  timeoutMs = 120000,
  now = () => Date.now(),
} = {}) {
  if (!sandboxProvider) throw new RuntimeError('Controlled Worker 需要 sandboxProvider', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  if (!modelBroker) throw new RuntimeError('Controlled Worker 需要 modelBroker', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });

  const runs = new Map();
  let closed = false;

  /** 兼容 Runtime Service 的两种调用风格：getResult(runId) 或 { runId }。 */
  function runIdOf(value) {
    return typeof value === 'string' ? value : value?.runId;
  }

  function recordEvent(record, kind, payload = {}, status = null) {
    record.events.push({
      kind,
      payload,
      ...(status ? { status } : {}),
      sequence: record.events.length + 1,
      at: new Date(now()).toISOString(),
    });
  }

  return {
    adapterId: CONTROLLED_WORKER_ADAPTER_ID,
    adapterVersion: '1.0.0',

    describeCapabilities() { return controlledWorkerManifest({ providerId }); },

    async attestIdentity() {
      const isolation = await sandboxProvider.verifyIsolation();
      return {
        adapterId: CONTROLLED_WORKER_ADAPTER_ID,
        adapterVersion: '1.0.0',
        identityKind: 'windows-appcontainer',
        sandboxProviderId: sandboxProvider.providerId,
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

      const prepared = await sandboxProvider.prepareSandbox({ runId, resourceLimits: { memoryMb: 256, cpus: 1, pidsLimit: 16 } });
      const sandboxId = prepared.sandboxId;
      const spec = sandboxProvider.buildLaunchSpec({ sandboxId });
      const externalRunId = `cw-run-${crypto.randomBytes(6).toString('hex')}`;
      const record = {
        runId,
        externalRunId,
        sandboxId,
        status: 'accepted',
        events: [],
        result: null,
        error: null,
        artifacts: [],
        bridge: null,
        proof,
        startedAt: now(),
        workspace: spec.workspace,
        budget,
      };
      runs.set(runId, record);
      recordEvent(record, 'accepted', { externalRunId }, 'accepted');

      const bridge = spawnBridgeWorker({
        workerPath: path.join(spec.workspace, 'worker.mjs'),
        cwd: spec.workspace,
        myAgentRoot: '',
        handshakeTimeoutMs: 15000,
        spawnCommand: spec.command,
        spawnArgs: spec.args,
        spawnEnv: spec.env,
        onEvent: (msg) => {
          if (msg.type === 'run.completed') {
            record.status = 'completed';
            record.result = msg.payload?.result ?? null;
            record.artifacts = Array.isArray(msg.payload?.artifacts) ? msg.payload.artifacts : [];
            recordEvent(record, 'completed', { result: record.result }, 'completed');
          } else if (msg.type === 'run.failed') {
            const code = String(msg.payload?.errorCode ?? '');
            // 模型请求超时/Provider 异常可能已在服务端产生副作用 → 不能当作普通失败
            const uncertain = ['MODEL_TIMEOUT', 'MODEL_PROVIDER_ERROR', 'MODEL_RESPONSE_TOO_LARGE',
              'WORKER_REQUEST_TIMEOUT', 'BRIDGE_TIMEOUT'].includes(code);
            record.status = uncertain ? 'outcome_unknown' : 'failed';
            record.error = msg.payload ?? {};
            recordEvent(record, uncertain ? 'outcome_unknown' : 'failed', record.error, record.status);
          } else if (msg.type === 'run.cancelled') {
            record.status = 'cancelled';
            recordEvent(record, 'cancelled', msg.payload ?? {}, 'cancelled');
          } else if (msg.type === 'run.event') {
            recordEvent(record, msg.payload?.kind ?? 'progress', msg.payload ?? {});
          }
        },
        onToolRequest: async (msg) => {
          const payload = msg.payload ?? {};
          if (payload.proof !== proof) {
            return { ok: false, error: 'Run Proof 不匹配', reasonCodes: [RUNTIME_ERROR.PROOF_INVALID] };
          }
          if (typeof onToolRequest !== 'function') {
            return { ok: false, error: '未配置工具代理', reasonCodes: ['PROXY_NOT_CONFIGURED'] };
          }
          const result = await onToolRequest({ runId, toolId: payload.toolId, args: payload.args, resource: payload.resource });
          recordEvent(record, 'tool_completed', { toolId: payload.toolId, ok: result?.ok === true, reasonCodes: result?.reasonCodes ?? [] });
          return result;
        },
        onModelRequest: async (msg) => {
          const result = await modelBroker.handleRequest({
            runId,
            payload: msg.payload ?? {},
            budget: record.budget,
          });
          return result;
        },
      });
      record.bridge = bridge;

      try {
        await bridge.handshake();
      } catch (error) {
        record.status = 'failed';
        recordEvent(record, 'failed', { errorCode: 'BRIDGE_HANDSHAKE_FAILED' }, 'failed');
        try { await sandboxProvider.destroySandbox({ sandboxId, retainDiagnostics: true }); } catch { /* ignore */ }
        throw new RuntimeError(`Worker 握手失败：${error?.message ?? error}`, {
          code: RUNTIME_ERROR.BRIDGE_TIMEOUT, details: { runId }, cause: error,
        });
      }

      // 父进程独立取得 Launcher 的 Token/Job 证明（不相信 Worker 自报）
      let launcherProof;
      try {
        launcherProof = await sandboxProvider.verifyStartRecord({ sandboxId, timeoutMs: 15000 });
      } catch (error) {
        record.status = 'failed';
        try { await sandboxProvider.destroySandbox({ sandboxId }); } catch { /* ignore */ }
        throw new RuntimeError(`Launcher 启动验证失败：${error?.message ?? error}`, {
          code: RUNTIME_ERROR.SANDBOX_UNAVAILABLE, details: { runId }, cause: error,
        });
      }
      record.launcherProof = launcherProof;
      recordEvent(record, 'progress', {
        stage: 'sandbox_verified',
        appContainerSid: launcherProof.appContainerSid ?? null,
        inJob: launcherProof.inJob === true,
        workerPid: launcherProof.pid ?? null,
      });
      // Run 状态机要求 accepted → running 才能进入终态
      recordEvent(record, 'started', { workerPid: launcherProof.pid ?? null }, 'started');

      try {
        await bridge.startRun({
          runId,
          text,
          proof,
          invocationContext,
          modelConfig: { providerId },
          memberDir: spec.workspace,
        });
      } catch (error) {
        record.status = 'outcome_unknown';
        recordEvent(record, 'outcome_unknown', { errorCode: 'BRIDGE_START_UNCERTAIN' }, 'outcome_unknown');
        throw new RuntimeError('Worker 启动结果未知（不自动重试）', {
          code: RUNTIME_ERROR.OUTCOME_UNKNOWN, details: { runId }, cause: error,
        });
      }

      // 等待终态（有上限，不伪造终态）
      try {
        await bridge.waitForTerminal(timeoutMs);
      } catch {
        record.status = 'outcome_unknown';
        recordEvent(record, 'outcome_unknown', { errorCode: 'WORKER_TERMINAL_TIMEOUT' }, 'outcome_unknown');
      }
      // Worker 退出但没有终态事件：保持未知，绝不伪造成 failed/completed
      if (!['completed', 'failed', 'cancelled', 'outcome_unknown'].includes(record.status)) {
        record.status = 'outcome_unknown';
        recordEvent(record, 'outcome_unknown', { errorCode: 'WORKER_EXITED_WITHOUT_TERMINAL' }, 'outcome_unknown');
      }

      // 收集 workspace 内的 Artifact 内容（只读 outputs/）
      if (record.status === 'completed') {
        try {
          record.artifacts = collectWorkspaceArtifacts(spec.workspace, record.artifacts);
        } catch (error) {
          record.artifacts = [];
          recordEvent(record, 'artifact_error', { error: String(error?.message ?? error).slice(0, 200) });
        }
      }

      // 正常终态清理 Workspace；outcome_unknown 保留诊断证据
      if (['completed', 'failed', 'cancelled'].includes(record.status)) {
        try {
          const destroyed = await sandboxProvider.destroySandbox({ sandboxId });
          record.cleanup = destroyed;
          recordEvent(record, 'progress', { stage: 'workspace_cleaned', removed: destroyed.workspaceRemoved === true });
        } catch (error) {
          record.cleanup = { destroyed: false, error: String(error?.message ?? error).slice(0, 200) };
          recordEvent(record, 'progress', { stage: 'workspace_cleanup_failed', error: record.cleanup.error });
        }
      }

      return { accepted: true, runId, externalRunId, status: record.status, launcherProof };
    },

    async cancelRun({ runId } = {}) {
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      if (record.status === 'completed' || record.status === 'failed' || record.status === 'cancelled') {
        return { cancelled: record.status === 'cancelled', status: record.status, alreadyTerminal: true };
      }
      try {
        record.bridge?.send({
          protocolVersion: 1,
          messageId: `cancel-${crypto.randomBytes(6).toString('hex')}`,
          requestId: null,
          runId,
          type: 'run.cancel',
          payload: { reason: 'user' },
        });
      } catch { /* 已退出 */ }
      let confirmed = false;
      try {
        const msg = await record.bridge?.waitFor('run.cancelled', 5000);
        confirmed = msg?.payload?.confirmed === true;
      } catch { confirmed = false; }
      if (!confirmed) {
        // 未确认取消：终止进程树，但不声称「已确认取消」
        try { record.bridge?.kill(); } catch { /* ignore */ }
        try { await sandboxProvider.cancelSandbox({ sandboxId: record.sandboxId }); } catch { /* ignore */ }
        record.status = 'outcome_unknown';
        recordEvent(record, 'outcome_unknown', { errorCode: 'CANCEL_UNCONFIRMED' }, 'outcome_unknown');
        return { cancelled: false, status: 'outcome_unknown', confirmed: false };
      }
      record.status = 'cancelled';
      recordEvent(record, 'cancelled', { confirmed: true }, 'cancelled');
      return { cancelled: true, status: 'cancelled', confirmed: true };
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
        ? await sandboxProvider.inspectSandbox({ sandboxId: record.sandboxId }).catch(() => null)
        : null;
      return {
        runId,
        externalRunId: record.externalRunId,
        status: record.status,
        sandboxProviderId: sandboxProvider.providerId,
        sandbox,
        launcherProof: record.launcherProof ?? null,
        eventCount: record.events.length,
      };
    },

    async streamEvents(runIdOrObject) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      return { events: [...record.events] };
    },

    async collectArtifacts(runIdOrObject) {
      const runId = runIdOf(runIdOrObject);
      const record = runs.get(runId);
      if (!record) throw new RuntimeError(`Run 不存在：${runId}`, { code: RUNTIME_ERROR.RUN_NOT_FOUND });
      return { artifacts: record.artifacts.map((a) => ({ ...a, content: a.content ?? '' })) };
    },

    async estimateCost() {
      return { amount: null, currency: null, confidence: 'unknown', note: 'Fake Provider 无真实计费' };
    },

    async close() {
      closed = true;
      for (const record of runs.values()) {
        try { record.bridge?.kill(); } catch { /* ignore */ }
        if (record.sandboxId) {
          try { await sandboxProvider.destroySandbox({ sandboxId: record.sandboxId, retainDiagnostics: record.status === 'outcome_unknown' }); } catch { /* ignore */ }
        }
      }
      runs.clear();
    },

    __runsForTests() { return runs; },
  };
}

/** 只收集 outputs/ 下的普通文件；拒绝符号链接、路径穿越、超限。 */
export function collectWorkspaceArtifacts(workspace, declared = []) {
  const outputsDir = path.join(workspace, 'outputs');
  const out = [];
  if (!fs.existsSync(outputsDir)) return out;
  const declaredNames = new Set((declared ?? []).map((a) => path.basename(String(a.path ?? ''))));
  for (const entry of fs.readdirSync(outputsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (declaredNames.size > 0 && !declaredNames.has(entry.name)) continue;
    const full = path.join(outputsDir, entry.name);
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) continue;
    if (stat.size > 8 * 1024 * 1024) continue;
    const content = fs.readFileSync(full);
    out.push({
      path: `outputs/${entry.name}`,
      kind: 'result',
      mediaType: entry.name.endsWith('.md') ? 'text/markdown' : 'text/plain',
      size: content.length,
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
      content: content.toString('utf8'),
    });
  }
  return out;
}

// Parent 侧 Bridge Client（POC-04）。
//
// 负责：spawn Worker、握手、派发 Run、接收事件、处理工具请求（转 Tool Gateway）、
// 处理崩溃与断连。
//
// 安全要点：
// - shell:false、windowsHide:true、最小环境变量白名单。
// - stdout 只解析协议 JSONL；非协议内容视为违规。
// - Worker 自报的 principalId / membershipId / mandateIds / committeeId 一律不信。
// - 工具请求必须带有效 Run Proof，且 Run 状态允许。

import { spawn } from 'node:child_process';
import { createLineDecoder, makeMessage, encodeMessage, BRIDGE_ERROR } from './protocol.mjs';
import { RuntimeError, RUNTIME_ERROR } from '../contracts.mjs';

/** 传给 Worker 的环境变量白名单（不含任何密钥）。 */
const ENV_WHITELIST = Object.freeze([
  'PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'HOME', 'USERPROFILE',
  'COMMITTEE_WORKER_RUN_DIR',
]);

function pickEnv(source) {
  const out = {};
  for (const key of ENV_WHITELIST) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

/**
 * 启动一个 Bridge Worker 子进程。
 *
 * @param {object} options
 * @param {string} options.workerPath worker.mjs 绝对路径
 * @param {string} options.cwd 可信运行目录
 * @param {number} [options.handshakeTimeoutMs=10000]
 * @param {function} [options.onEvent] 收到 Run 事件
 * @param {function} [options.onToolRequest] 处理工具请求，返回 { ok, result, error, reasonCodes }
 */
export function spawnBridgeWorker({
  workerPath,
  cwd,
  handshakeTimeoutMs = 10000,
  onEvent = () => {},
  onToolRequest = null,
  env = process.env,
  // POC-12：可选的自定义启动命令（Windows AppContainer Launcher）。
  // 默认直接 spawn Worker；外部旧 Runtime 不再参与。
  spawnCommand = null,
  spawnArgs = null,
  spawnEnv = null,
  onModelRequest = null,
  onCheckpointRequest = null,
  onToolReconcile = null,
  existingChild = null,
  onProtocolViolation = null,
  expectedRunId = null,
} = {}) {
  const command = spawnCommand ?? process.execPath;
  const args = spawnArgs ?? [workerPath];
  const childEnv = spawnEnv
    ? { ...spawnEnv }
    : { ...pickEnv(env) };
  const child = existingChild ?? spawn(command, args, {
    cwd,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
  });

  const state = {
    ready: false,
    exited: false,
    exitCode: null,
    stderrTail: '',
    seenMessageIds: new Set(),
    protocolViolations: [],
    events: [],
    toolRequests: [],
    modelRequests: [],
  };

  // waiter: type → Map<id, {resolve,reject,timer,signal,onAbort}>
  const waiters = new Map();
  let waiterSeq = 0;

  function removeWaiter(type, id) {
    const map = waiters.get(type);
    if (!map) return null;
    const entry = map.get(id);
    if (!entry) return null;
    map.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener?.('abort', entry.onAbort);
    if (map.size === 0) waiters.delete(type);
    return entry;
  }

  function rejectWaiter(type, id, error) {
    const entry = removeWaiter(type, id);
    if (entry) entry.reject(error);
  }

  function settle(type, payload) {
    const map = waiters.get(type);
    if (!map) return;
    for (const [id, entry] of [...map.entries()]) {
      removeWaiter(type, id);
      entry.resolve(payload);
    }
  }

  function waitFor(type, timeoutMs, { signal = null } = {}) {
    const id = ++waiterSeq;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null, signal, onAbort: null };
      entry.onAbort = () => rejectWaiter(type, id, new RuntimeError(`等待 ${type} 被取消`, {
        code: RUNTIME_ERROR.OUTCOME_UNKNOWN, details: { type },
      }));
      if (signal) {
        if (signal.aborted) {
          reject(new RuntimeError(`等待 ${type} 已取消`, { code: RUNTIME_ERROR.OUTCOME_UNKNOWN, details: { type } }));
          return;
        }
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      const map = waiters.get(type) ?? new Map();
      map.set(id, entry);
      waiters.set(type, map);
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          rejectWaiter(type, id, new RuntimeError(`等待 ${type} 超时`, {
            code: RUNTIME_ERROR.BRIDGE_TIMEOUT, details: { type },
          }));
        }, timeoutMs);
        entry.timer.unref?.();
      }
    });
  }

  function rejectAllWaiters(error) {
    for (const [type, map] of [...waiters.entries()]) {
      for (const id of [...map.keys()]) rejectWaiter(type, id, error);
    }
  }

  function send(message) {
    if (state.exited || child.stdin.destroyed || child.stdin.writableEnded) {
      throw new RuntimeError('Worker 已退出或 stdin 已关闭，无法发送消息', { code: RUNTIME_ERROR.WORKER_CRASHED });
    }
    child.stdin.write(encodeMessage(message));
  }
  child.stdin.on('error', () => { /* Worker 已退出时的 EPIPE；状态由 exit 处理 */ });

  function safeSend(message) {
    try { send(message); return true; } catch (error) {
      state.protocolViolations.push({ code: 'WORKER_GONE_WHILE_RESPONDING', message: String(error?.message ?? error).slice(0, 200) });
      return false;
    }
  }

  const decoder = createLineDecoder({
    onMessage: async (msg) => {
      if (!msg || typeof msg !== 'object' || typeof msg.messageId !== 'string' || typeof msg.type !== 'string') {
        state.protocolViolations.push({ code: 'PROTOCOL_INVALID_MESSAGE' });
        if (typeof onProtocolViolation === 'function') onProtocolViolation({ code: 'PROTOCOL_INVALID_MESSAGE' });
        return;
      }
      if (expectedRunId && msg.runId && msg.runId !== expectedRunId) {
        state.protocolViolations.push({ code: 'RUN_ID_MISMATCH', expected: expectedRunId, actual: msg.runId });
        if (typeof onProtocolViolation === 'function') onProtocolViolation({ code: 'RUN_ID_MISMATCH', expected: expectedRunId, actual: msg.runId });
        return;
      }
      // 重复 messageId 不重复处理
      if (state.seenMessageIds.has(msg.messageId)) {
        state.protocolViolations.push({ code: 'DUPLICATE_MESSAGE_ID', messageId: msg.messageId });
        if (typeof onProtocolViolation === 'function') onProtocolViolation({ code: 'DUPLICATE_MESSAGE_ID', messageId: msg.messageId });
        return;
      }
      state.seenMessageIds.add(msg.messageId);

      switch (msg.type) {
        case 'bridge.ready':
          state.ready = true;
          settle('bridge.ready', msg);
          break;
        case 'run.accepted':
          settle('run.accepted', msg);
          break;
        case 'run.event':
          state.events.push(msg);
          onEvent(msg);
          break;
        case 'run.completed':
          state.events.push(msg);
          onEvent(msg);
          settle('run.completed', msg);
          break;
        case 'run.failed':
          state.events.push(msg);
          onEvent(msg);
          settle('run.failed', msg);
          break;
        case 'run.cancelled':
          onEvent(msg);
          settle('run.cancelled', msg);
          break;
        case 'bridge.tool.request': {
          state.toolRequests.push(msg);
          if (typeof onToolRequest !== 'function') {
            safeSend(makeMessage({
              type: 'bridge.tool.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ok: false,
                error: 'Parent 未配置工具代理',
                reasonCodes: ['PROXY_NOT_CONFIGURED'],
              },
            }));
            break;
          }
          try {
            const outcome = await onToolRequest(msg);
            safeSend(makeMessage({
              type: 'bridge.tool.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ok: outcome?.ok === true,
                outcome: outcome?.outcome ?? null,
                outcomeUnknown: outcome?.outcomeUnknown === true,
                invocationId: outcome?.invocationId ?? null,
                executed: outcome?.executed === true,
                result: outcome?.result ?? null,
                error: outcome?.error ?? null,
                reasonCodes: outcome?.reasonCodes ?? [],
              },
            }));
          } catch (error) {
            safeSend(makeMessage({
              type: 'bridge.tool.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ok: false,
                error: String(error?.message ?? error).slice(0, 300),
                reasonCodes: [error?.code ?? 'PROXY_FAILED'],
              },
            }));
          }
          break;
        }
        case 'bridge.checkpoint': {
          if (typeof onCheckpointRequest !== 'function') {
            safeSend(makeMessage({
              type: 'bridge.checkpoint.response', runId: msg.runId,
              payload: { requestId: msg.payload?.requestId ?? msg.requestId, ok: false, errorCode: 'CHECKPOINT_HANDLER_NOT_CONFIGURED' },
            }));
            break;
          }
          try {
            const outcome = await onCheckpointRequest(msg);
            safeSend(makeMessage({
              type: 'bridge.checkpoint.response', runId: msg.runId,
              payload: { requestId: msg.payload?.requestId ?? msg.requestId, ...(outcome ?? { ok: true }) },
            }));
          } catch (error) {
            safeSend(makeMessage({
              type: 'bridge.checkpoint.response', runId: msg.runId,
              payload: { requestId: msg.payload?.requestId ?? msg.requestId, ok: false, errorCode: error?.code ?? 'CHECKPOINT_PERSIST_FAILED' },
            }));
          }
          break;
        }
        case 'bridge.tool.reconcile': {
          if (typeof onToolReconcile !== 'function') {
            safeSend(makeMessage({
              type: 'bridge.tool.reconcile.response', runId: msg.runId,
              payload: { requestId: msg.payload?.requestId ?? msg.requestId, state: 'not_found' },
            }));
            break;
          }
          try {
            const outcome = await onToolReconcile(msg);
            safeSend(makeMessage({
              type: 'bridge.tool.reconcile.response', runId: msg.runId,
              payload: { requestId: msg.payload?.requestId ?? msg.requestId, ...(outcome ?? { state: 'not_found' }) },
            }));
          } catch (error) {
            safeSend(makeMessage({
              type: 'bridge.tool.reconcile.response', runId: msg.runId,
              payload: { requestId: msg.payload?.requestId ?? msg.requestId, state: 'error', errorCode: error?.code ?? 'RECONCILE_FAILED' },
            }));
          }
          break;
        }
        case 'bridge.model.request': {
          state.modelRequests.push(msg);
          if (typeof onModelRequest !== 'function') {
            safeSend(makeMessage({
              type: 'bridge.model.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ok: false,
                error: 'Parent 未配置模型代理',
                errorCode: 'MODEL_BROKER_NOT_CONFIGURED',
              },
            }));
            break;
          }
          try {
            const outcome = await onModelRequest(msg);
            safeSend(makeMessage({
              type: 'bridge.model.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ...outcome,
              },
            }));
          } catch (error) {
            safeSend(makeMessage({
              type: 'bridge.model.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ok: false,
                error: String(error?.message ?? error).slice(0, 300),
                errorCode: error?.code ?? 'MODEL_BROKER_ERROR',
              },
            }));
          }
          break;
        }
        case 'bridge.error':
          state.protocolViolations.push(msg.payload ?? {});
          if (typeof onProtocolViolation === 'function') onProtocolViolation({ code: 'BRIDGE_ERROR', ...(msg.payload ?? {}) });
          break;
        default:
          state.protocolViolations.push({ type: msg.type, reason: 'unexpected' });
          if (typeof onProtocolViolation === 'function') onProtocolViolation({ code: 'UNKNOWN_MESSAGE_TYPE', type: msg.type });
          break;
      }
    },
    onError: (error) => {
      const violation = {
        code: error?.code ?? BRIDGE_ERROR.MALFORMED,
        message: String(error?.message ?? error).slice(0, 200),
      };
      state.protocolViolations.push(violation);
      if (typeof onProtocolViolation === 'function') onProtocolViolation(violation);
    },
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => decoder.push(chunk));
  child.stdout.on('end', () => decoder.flush());

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    // stderr 是普通日志；只保留尾部，避免无界增长
    state.stderrTail = (state.stderrTail + chunk).slice(-4000);
  });

  child.on('exit', (code) => {
    state.exited = true;
    state.exitCode = code;
    // 先唤醒 exit 等待者，再拒绝所有业务等待者：Worker 已死，不能再等业务消息。
    settle('exit', { code });
    rejectAllWaiters(new RuntimeError(`Worker 已退出（code=${code}）`, {
      code: RUNTIME_ERROR.WORKER_CRASHED, details: { exitCode: code },
    }));
  });

  /** 握手。 */
  async function handshake() {
    send(makeMessage({ type: 'bridge.hello', payload: {} }));
    await waitFor('bridge.ready', handshakeTimeoutMs);
    return true;
  }

  /** 派发 Run。 */
  async function startRun({ runId, text, proof, invocationContext, modelConfig, memberDir, sessionId, budget = null, agentContext = null }) {
    send(makeMessage({
      type: 'run.start',
      runId,
      payload: { runId, text, proof, invocationContext, agentContext, modelConfig, memberDir, sessionId, budget },
    }));
    return waitFor('run.accepted', handshakeTimeoutMs);
  }

  /** 等待 Run 终态（completed/failed/cancelled 任一）。 */
  async function waitForTerminal(timeoutMs, { signal = null } = {}) {
    const controllers = [];
    const onOuterAbort = () => { for (const c of controllers) c.abort(signal?.reason ?? new Error('RUN_CANCELLED')); };
    if (signal) {
      if (signal.aborted) throw new RuntimeError('等待终态已取消', { code: RUNTIME_ERROR.OUTCOME_UNKNOWN });
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const make = (type) => {
      const local = new AbortController();
      controllers.push(local);
      return waitFor(type, timeoutMs, { signal: local.signal });
    };
    try {
      return await Promise.race([
        make('run.completed'), make('run.failed'), make('run.cancelled'), make('exit'),
      ]);
    } finally {
      if (signal) signal.removeEventListener?.('abort', onOuterAbort);
      for (const c of controllers) c.abort(new Error('terminal already settled'));
    }
  }

  async function shutdown(timeoutMs = 5000) {
    try { if (child.stdin.writable && !child.stdin.writableEnded) send(makeMessage({ type: 'bridge.shutdown', payload: {} })); } catch { /* 已退出 */ }
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    const exit = await new Promise((resolve) => {
      if (state.exited) return resolve({ exited: true, code: state.exitCode });
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => finish({ exited: false, code: null }), timeoutMs);
      timer.unref?.();
      child.once('exit', (code) => finish({ exited: true, code }));
    });
    if (!exit.exited) {
      try { child.kill(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        if (state.exited) return resolve();
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    rejectAllWaiters(new RuntimeError('Bridge 已关闭', { code: RUNTIME_ERROR.WORKER_CRASHED }));
    return { ...exit, stateExited: state.exited };
  }

  return {
    child,
    state,
    handshake,
    startRun,
    waitForTerminal,
    waitFor,
    send,
    shutdown,
    kill() { try { child.kill(); } catch { /* 忽略 */ } },
    close() {
      rejectAllWaiters(new RuntimeError('Bridge 已关闭', { code: RUNTIME_ERROR.WORKER_CRASHED }));
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    },
    get pendingWaiterCount() { return [...waiters.values()].reduce((n, m) => n + m.size, 0); },
  };
}

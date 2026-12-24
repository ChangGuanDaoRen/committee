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
  'COMMITTEE_MY_AGENT_ROOT', 'COMMITTEE_WORKER_RUN_DIR',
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
 * @param {string} options.myAgentRoot my-agent 根目录
 * @param {number} [options.handshakeTimeoutMs=10000]
 * @param {function} [options.onEvent] 收到 Run 事件
 * @param {function} [options.onToolRequest] 处理工具请求，返回 { ok, result, error, reasonCodes }
 */
export function spawnBridgeWorker({
  workerPath,
  cwd,
  myAgentRoot,
  handshakeTimeoutMs = 10000,
  onEvent = () => {},
  onToolRequest = null,
  env = process.env,
  // POC-12：可选的自定义启动命令（Windows AppContainer Launcher）。
  // 默认仍是直接 spawn node worker（my-agent 路径不变）。
  spawnCommand = null,
  spawnArgs = null,
  spawnEnv = null,
  onModelRequest = null,
} = {}) {
  const command = spawnCommand ?? process.execPath;
  const args = spawnArgs ?? [workerPath];
  const childEnv = spawnEnv
    ? { ...spawnEnv }
    : { ...pickEnv(env), COMMITTEE_MY_AGENT_ROOT: myAgentRoot };
  const child = spawn(command, args, {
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

  const waiters = new Map();

  function settle(type, payload) {
    const list = waiters.get(type) ?? [];
    waiters.delete(type);
    for (const resolve of list) resolve(payload);
  }

  function waitFor(type, timeoutMs) {
    return new Promise((resolve, reject) => {
      const list = waiters.get(type) ?? [];
      list.push(resolve);
      waiters.set(type, list);
      if (timeoutMs) {
        setTimeout(() => reject(new RuntimeError(`等待 ${type} 超时`, {
          code: RUNTIME_ERROR.BRIDGE_TIMEOUT, details: { type },
        })), timeoutMs).unref?.();
      }
    });
  }

  function send(message) {
    if (state.exited) {
      throw new RuntimeError('Worker 已退出，无法发送消息', { code: RUNTIME_ERROR.WORKER_CRASHED });
    }
    child.stdin.write(encodeMessage(message));
  }

  const decoder = createLineDecoder({
    onMessage: async (msg) => {
      // 重复 messageId 不重复处理
      if (state.seenMessageIds.has(msg.messageId)) return;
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
            send(makeMessage({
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
            send(makeMessage({
              type: 'bridge.tool.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ok: outcome?.ok === true,
                result: outcome?.result ?? null,
                error: outcome?.error ?? null,
                reasonCodes: outcome?.reasonCodes ?? [],
              },
            }));
          } catch (error) {
            send(makeMessage({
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
        case 'bridge.model.request': {
          state.modelRequests.push(msg);
          if (typeof onModelRequest !== 'function') {
            send(makeMessage({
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
            send(makeMessage({
              type: 'bridge.model.response',
              runId: msg.runId,
              payload: {
                requestId: msg.payload?.requestId ?? msg.requestId,
                ...outcome,
              },
            }));
          } catch (error) {
            send(makeMessage({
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
          break;
        default:
          state.protocolViolations.push({ type: msg.type, reason: 'unexpected' });
          break;
      }
    },
    onError: (error) => {
      // stdout 出现非协议内容：记为违规，但不静默吞掉
      state.protocolViolations.push({
        code: error?.code ?? BRIDGE_ERROR.MALFORMED,
        message: String(error?.message ?? error).slice(0, 200),
      });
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
    settle('exit', { code });
  });

  /** 握手。 */
  async function handshake() {
    send(makeMessage({ type: 'bridge.hello', payload: {} }));
    await waitFor('bridge.ready', handshakeTimeoutMs);
    return true;
  }

  /** 派发 Run。 */
  async function startRun({ runId, text, proof, invocationContext, modelConfig, memberDir, sessionId }) {
    send(makeMessage({
      type: 'run.start',
      runId,
      payload: { runId, text, proof, invocationContext, modelConfig, memberDir, sessionId },
    }));
    return waitFor('run.accepted', handshakeTimeoutMs);
  }

  /** 等待 Run 终态（completed/failed/cancelled 任一）。 */
  async function waitForTerminal(timeoutMs) {
    const done = Promise.race([
      waitFor('run.completed', timeoutMs),
      waitFor('run.failed', timeoutMs),
      waitFor('run.cancelled', timeoutMs),
      waitFor('exit', timeoutMs),
    ]);
    return done;
  }

  async function shutdown() {
    try { send(makeMessage({ type: 'bridge.shutdown', payload: {} })); } catch { /* 已退出 */ }
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    // 给进程一点时间正常退出，否则强制终止
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 忽略 */ } resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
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
  };
}

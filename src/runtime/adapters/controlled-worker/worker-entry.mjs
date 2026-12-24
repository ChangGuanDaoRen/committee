#!/usr/bin/env node
// Committee Controlled Worker（POC-12）。
//
// 这个文件被复制到每个 Run 的独立 Workspace 中，由 Windows AppContainer
// Launcher 以 node.exe 启动。它**只使用 Node 内建模块**，不 import 仓库代码，
// 不访问网络，不执行 Shell，不读写 Workspace 之外的路径。
//
// 与宿主之间只通过 stdout/stdin 的严格 JSONL Bridge 通信。
// Worker 自报的任何身份字段都不被宿主信任；身份由宿主按 runId 重建。

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const PROTOCOL_VERSION = 1;
const workspace = process.argv[2];
if (!workspace || !path.isAbsolute(workspace)) {
  process.stderr.write('controlled-worker: workspace 参数必须是绝对路径\n');
  process.exit(2);
}

let messageCounter = 0;
const pending = new Map();
let activeRun = null;

function send(type, { runId = activeRun?.runId ?? null, requestId = null, payload = {} } = {}) {
  messageCounter += 1;
  const message = {
    protocolVersion: PROTOCOL_VERSION,
    messageId: `w-${process.pid}-${messageCounter}`,
    requestId,
    runId,
    type,
    payload,
  };
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function request(type, payload, timeoutMs = 30000) {
  const requestId = `req-${crypto.randomBytes(8).toString('hex')}`;
  const message = {
    protocolVersion: PROTOCOL_VERSION,
    messageId: `w-${process.pid}-${++messageCounter}`,
    requestId,
    runId: activeRun?.runId ?? null,
    type,
    payload,
  };
  process.stdout.write(`${JSON.stringify(message)}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(Object.assign(new Error(`${type} 超时`), { code: 'WORKER_REQUEST_TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    pending.set(requestId, { resolve, reject, timer, type });
  });
}

async function askModel({ providerId, messages, maxOutputTokens = 512 }) {
  const result = await request('bridge.model.request', { providerId, messages, maxOutputTokens });
  if (!result || result.ok !== true) {
    throw Object.assign(new Error(String(result?.error ?? '模型请求失败')), {
      code: result?.errorCode ?? 'MODEL_REQUEST_FAILED',
    });
  }
  return result.response;
}

function tryParsePlan(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* 不是 JSON，按普通文本处理 */ }
  return null;
}

function writeArtifact(name, content) {
  const outputsDir = path.join(workspace, 'outputs');
  fs.mkdirSync(outputsDir, { recursive: true });
  const safeName = String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'result.md';
  const target = path.join(outputsDir, safeName);
  const resolved = path.resolve(target);
  if (!resolved.startsWith(path.resolve(outputsDir) + path.sep)) {
    throw Object.assign(new Error('Artifact 路径越界'), { code: 'ARTIFACT_PATH_FORBIDDEN' });
  }
  const tmp = `${resolved}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, String(content ?? ''), 'utf8');
  fs.renameSync(tmp, resolved);
  const buf = fs.readFileSync(resolved);
  return {
    path: `outputs/${safeName}`,
    kind: 'result',
    mediaType: 'text/markdown',
    size: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

async function executeRun(payload) {
  const text = String(payload?.text ?? '');
  const providerId = String(payload?.providerId ?? payload?.modelConfig?.providerId ?? '');
  if (!providerId) throw Object.assign(new Error('缺少 providerId'), { code: 'PROVIDER_REQUIRED' });

  send('run.event', { payload: { kind: 'progress', stage: 'model_request_1' } });
  let model = await askModel({
    providerId,
    messages: [
      { role: 'system', content: '你是 Committee 受控 Worker。只能返回 JSON 计划的工具调用或最终结果。' },
      { role: 'user', content: text },
    ],
    maxOutputTokens: 512,
  });

  let plan = tryParsePlan(model.text);
  let toolResult = null;
  if (plan && plan.type === 'tool_call') {
    send('run.event', { payload: { kind: 'progress', stage: 'tool_request', toolId: plan.toolId } });
    const toolResponse = await request('bridge.tool.request', {
      toolId: String(plan.toolId ?? ''),
      args: { committeeId: activeRun?.committeeId ?? null, ...(plan.args ?? {}) },
      resource: activeRun?.committeeId ? { type: 'committee', id: activeRun.committeeId } : null,
      proof: activeRun?.proof ?? null,
    }, 30000);
    toolResult = toolResponse;
    if (!toolResponse || toolResponse.ok !== true) {
      throw Object.assign(new Error(`工具调用被拒绝：${toolResponse?.error ?? 'unknown'}`), {
        code: 'TOOL_CALL_DENIED',
      });
    }
    send('run.event', { payload: { kind: 'progress', stage: 'model_request_2' } });
    model = await askModel({
      providerId,
      messages: [
        { role: 'system', content: '你是 Committee 受控 Worker。根据工具结果给出最终总结。' },
        { role: 'user', content: text },
        { role: 'assistant', content: JSON.stringify(plan) },
        { role: 'tool', content: JSON.stringify(toolResponse.result ?? null) },
      ],
      maxOutputTokens: 512,
    });
    plan = tryParsePlan(model.text);
  }

  const finalText = plan && plan.type === 'final'
    ? String(plan.text ?? '')
    : String(model.text ?? '');

  const artifact = writeArtifact('result.md', [
    '# Controlled Worker Result',
    '',
    finalText,
    '',
    `toolResult: ${toolResult ? JSON.stringify(toolResult.result ?? null).slice(0, 2000) : '(none)'}`,
  ].join('\n'));

  send('run.completed', {
    payload: {
      result: {
        text: finalText,
        usage: model.usage ?? null,
        toolCalls: toolResult ? 1 : 0,
      },
      artifacts: [artifact],
    },
  });
  activeRun = null;
  // 一次性 Worker：发送终态后立即退出，释放 Workspace 文件句柄
  setTimeout(() => process.exit(0), 50).unref?.();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send('bridge.error', { payload: { errorCode: 'WORKER_MALFORMED_MESSAGE' } });
    return;
  }
  if (message.protocolVersion !== PROTOCOL_VERSION) {
    send('bridge.error', { payload: { errorCode: 'WORKER_PROTOCOL_VERSION_MISMATCH' } });
    return;
  }

  const correlationId = message.requestId ?? message.payload?.requestId ?? null;
  const waiter = correlationId ? pending.get(correlationId) : null;
  if (waiter && (message.type === 'bridge.model.response' || message.type === 'bridge.tool.response')) {
    pending.delete(correlationId);
    clearTimeout(waiter.timer);
    waiter.resolve(message.payload ?? {});
    return;
  }

  switch (message.type) {
    case 'bridge.hello': {
      send('bridge.ready', { payload: { workerVersion: 'poc12-controlled-worker-v1', pid: process.pid } });
      return;
    }
    case 'run.start': {
      if (activeRun) {
        send('run.failed', { payload: { errorCode: 'WORKER_ALREADY_RUNNING' } });
        return;
      }
      activeRun = {
        runId: message.payload?.runId ?? message.runId,
        proof: message.payload?.proof ?? null,
        committeeId: message.payload?.invocationContext?.committeeId ?? null,
      };
      send('run.accepted', { payload: { workerPid: process.pid } });
      try {
        await executeRun(message.payload ?? {});
      } catch (error) {
        send('run.failed', {
          payload: {
            errorCode: error?.code ?? 'WORKER_EXECUTION_FAILED',
            message: String(error?.message ?? error).slice(0, 500),
          },
        });
        activeRun = null;
      }
      return;
    }
    case 'run.cancel': {
      send('run.cancelled', { payload: { confirmed: true, reason: message.payload?.reason ?? null } });
      activeRun = null;
      setTimeout(() => process.exit(0), 10).unref?.();
      return;
    }
    case 'bridge.shutdown': {
      send('bridge.ready', { payload: { shuttingDown: true } });
      setTimeout(() => process.exit(0), 10).unref?.();
      return;
    }
    default:
      send('bridge.error', { payload: { errorCode: 'WORKER_UNKNOWN_MESSAGE_TYPE', type: message.type } });
  }
});

rl.on('close', () => {
  process.exit(0);
});

send('bridge.ready', { payload: { workerVersion: 'poc12-controlled-worker-v1', pid: process.pid } });

#!/usr/bin/env node
// Committee Controlled Worker（POC-12.1）。
//
// 只使用 Node 内建模块；不访问网络；不执行 Shell；只读写 Workspace。
// 与宿主通过 stdout/stdin 严格 JSONL Bridge 通信。
//
// POC-12.1：真正的多轮 Agent 循环；取消时停止接受新请求，等待活跃请求排空；
// 不能排空则明确 reported confirmed=false（Parent 转 outcome_unknown）。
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
const activeRequests = new Set();
let activeRun = null;
let cancelRequested = false;

function send(type, { runId = activeRun?.runId ?? null, requestId = null, payload = {} } = {}) {
  messageCounter += 1;
  process.stdout.write(`${JSON.stringify({
    protocolVersion: PROTOCOL_VERSION, messageId: `w-${process.pid}-${messageCounter}`,
    requestId, runId, type, payload,
  })}\n`);
}

function request(type, payload, timeoutMs = 30000) {
  if (cancelRequested) {
    return Promise.reject(Object.assign(new Error('Run 已取消，拒绝新请求'), { code: 'RUN_CANCELLED' }));
  }
  const requestId = `req-${crypto.randomBytes(8).toString('hex')}`;
  messageCounter += 1;
  process.stdout.write(`${JSON.stringify({
    protocolVersion: PROTOCOL_VERSION, messageId: `w-${process.pid}-${messageCounter}`,
    requestId, runId: activeRun?.runId ?? null, type, payload: { ...payload, requestId },
  })}\n`);
  activeRequests.add(requestId);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId); activeRequests.delete(requestId);
      reject(Object.assign(new Error(`${type} 超时`), { code: 'WORKER_REQUEST_TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    pending.set(requestId, { resolve, reject, timer, type, requestId });
  });
}

async function askModel({ providerId, messages, maxOutputTokens = 512 }) {
  const result = await request('bridge.model.request', { providerId, messages, maxOutputTokens }, 30000);
  if (!result || result.ok !== true) {
    throw Object.assign(new Error(String(result?.error ?? '模型请求失败')), {
      code: result?.errorCode ?? 'MODEL_REQUEST_FAILED', outcomeUnknown: result?.outcomeUnknown === true,
    });
  }
  return result.response;
}

function tryParsePlan(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try { const parsed = JSON.parse(trimmed); return parsed && typeof parsed === 'object' ? parsed : null; }
  catch { return null; }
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
    path: `outputs/${safeName}`, kind: 'result', mediaType: 'text/markdown',
    size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

async function executeRun(payload) {
  const text = String(payload?.text ?? '');
  const providerId = String(payload?.providerId ?? payload?.modelConfig?.providerId ?? '');
  if (!providerId) throw Object.assign(new Error('缺少 providerId'), { code: 'PROVIDER_REQUIRED' });
  const maxModelRequests = Math.max(1, Math.min(Number(payload?.budget?.maxModelRequests ?? 8) || 8, 32));
  const maxToolInvocations = Math.max(0, Math.min(Number(payload?.budget?.maxToolInvocations ?? 32) || 32, 64));
  const messages = [
    { role: 'system', content: '你是 Committee 受控 Worker。只能使用 committee_tool_invoke 工具；返回 JSON 计划。' },
    { role: 'user', content: text },
  ];
  const toolResults = [];
  let modelCalls = 0;
  let toolCalls = 0;
  let finalText = '';

  while (modelCalls < maxModelRequests) {
    if (cancelRequested) throw Object.assign(new Error('RUN_CANCELLED'), { code: 'RUN_CANCELLED' });
    send('run.event', { payload: { kind: 'progress', stage: 'model_request', modelCall: modelCalls + 1 } });
    modelCalls += 1;
    const model = await askModel({ providerId, messages, maxOutputTokens: 512 });
    if (cancelRequested) throw Object.assign(new Error('RUN_CANCELLED'), { code: 'RUN_CANCELLED' });
    const plan = tryParsePlan(model.text);
    if (plan && plan.type === 'tool_call') {
      if (toolCalls >= maxToolInvocations) {
        throw Object.assign(new Error('工具调用次数超过预算'), { code: 'TOOL_BUDGET_EXCEEDED' });
      }
      toolCalls += 1;
      send('run.event', { payload: { kind: 'progress', stage: 'tool_request', toolId: plan.toolId } });
      const toolResponse = await request('bridge.tool.request', {
        toolId: String(plan.toolId ?? ''),
        // 只提交模型参数；committeeId/resource/proof 由 Parent 决定并拒绝覆盖
        args: plan.args ?? {},
        ...(plan.cancellable === false ? { cancellable: false } : {}),
      }, 30000);
      if (cancelRequested) throw Object.assign(new Error('RUN_CANCELLED'), { code: 'RUN_CANCELLED' });
      if (!toolResponse || toolResponse.ok !== true) {
        throw Object.assign(new Error(`工具调用被拒绝：${toolResponse?.error ?? 'unknown'}`), {
          code: 'TOOL_CALL_DENIED', outcomeUnknown: toolResponse?.outcomeUnknown === true,
        });
      }
      toolResults.push(toolResponse.result ?? null);
      messages.push({ role: 'assistant', content: JSON.stringify(plan) });
      messages.push({ role: 'tool', content: JSON.stringify(toolResponse.result ?? null).slice(0, 4000) });
      continue;
    }
    finalText = plan && plan.type === 'final' ? String(plan.text ?? '') : String(model.text ?? '');
    break;
  }
  if (!finalText) finalText = `达到最大模型请求数 ${maxModelRequests}，停止循环。`;

  const artifact = writeArtifact('result.md', [
    '# Controlled Worker Result', '', finalText, '',
    `modelCalls: ${modelCalls}`, `toolCalls: ${toolCalls}`,
    `toolResults: ${JSON.stringify(toolResults).slice(0, 4000)}`,
  ].join('\n'));
  return { text: finalText, usage: null, toolCalls, modelCalls, artifacts: [artifact] };
}

function finish(status, payload) {
  send(status, { payload });
  activeRun = null;
  setTimeout(() => process.exit(status === 'run.failed' ? 1 : 0), 50).unref?.();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch {
    send('bridge.error', { payload: { errorCode: 'WORKER_MALFORMED_MESSAGE' } }); return;
  }
  if (message.protocolVersion !== PROTOCOL_VERSION) {
    send('bridge.error', { payload: { errorCode: 'WORKER_PROTOCOL_VERSION_MISMATCH' } }); return;
  }
  const correlationId = message.requestId ?? message.payload?.requestId ?? null;
  const waiter = correlationId ? pending.get(correlationId) : null;
  if (waiter && (message.type === 'bridge.model.response' || message.type === 'bridge.tool.response')) {
    pending.delete(correlationId); activeRequests.delete(correlationId); clearTimeout(waiter.timer);
    waiter.resolve(message.payload ?? {}); return;
  }
  switch (message.type) {
    case 'bridge.hello':
      send('bridge.ready', { payload: { workerVersion: 'poc12.1-controlled-worker-v2', pid: process.pid } });
      return;
    case 'run.start': {
      if (activeRun) { send('run.failed', { payload: { errorCode: 'WORKER_ALREADY_RUNNING' } }); return; }
      activeRun = {
        runId: message.payload?.runId ?? message.runId, proof: message.payload?.proof ?? null,
        committeeId: message.payload?.invocationContext?.committeeId ?? null,
      };
      send('run.accepted', { payload: { workerPid: process.pid } });
      try {
        const result = await executeRun(message.payload ?? {});
        finish('run.completed', { result: { text: result.text, usage: null, toolCalls: result.toolCalls, modelCalls: result.modelCalls }, artifacts: result.artifacts });
      } catch (error) {
        if (cancelRequested || error?.code === 'RUN_CANCELLED') {
          // 取消由 run.cancel 处理；这里只确保不把取消伪装成 failure
          return;
        }
        finish('run.failed', {
          errorCode: error?.code ?? 'WORKER_EXECUTION_FAILED',
          message: String(error?.message ?? error).slice(0, 500),
          outcomeUnknown: error?.outcomeUnknown === true,
        });
      }
      return;
    }
    case 'run.cancel': {
      cancelRequested = true;
      send('run.event', { payload: { kind: 'progress', stage: 'cancelling' } });
      const deadline = Date.now() + 2000;
      while (activeRequests.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const unresolved = [...activeRequests];
      send('run.cancelled', { payload: { confirmed: unresolved.length === 0, drained: unresolved.length === 0, unresolvedRequestIds: unresolved } });
      activeRun = null;
      setTimeout(() => process.exit(0), 30).unref?.();
      return;
    }
    case 'bridge.shutdown':
      send('bridge.ready', { payload: { shuttingDown: true } });
      setTimeout(() => process.exit(0), 10).unref?.();
      return;
    default:
      send('bridge.error', { payload: { errorCode: 'WORKER_UNKNOWN_MESSAGE_TYPE', type: message.type } });
  }
});

rl.on('close', () => process.exit(0));
send('bridge.ready', { payload: { workerVersion: 'poc12.1-controlled-worker-v2', pid: process.pid } });

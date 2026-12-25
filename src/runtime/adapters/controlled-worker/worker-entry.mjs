#!/usr/bin/env node
// Committee Controlled Worker：Committee Native Agent Engine 的隔离执行载体。
//
// 只使用 Node 内建模块与随包复制到 Workspace 的 Committee Agent Engine；
// 不访问网络、不执行 Shell、只读写 Workspace。
// 与宿主通过 stdout/stdin 严格 JSONL Bridge 通信。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import vm from 'node:vm';

const PROTOCOL_VERSION = 1;
const workspace = process.argv[2];
if (!workspace || !path.isAbsolute(workspace)) {
  process.stderr.write('controlled-worker: workspace 参数必须是绝对路径\n');
  process.exit(2);
}

/**
 * 在 AppContainer 内加载 Committee Native Agent Engine。
 *
 * 直接用 ESM 相对 import 会让 Node loader 对盘符根（C:\）做 realpath，
 * AppContainer 无权 lstat 根目录。这里用 vm.SourceTextModule 从 Workspace
 * 内的白名单源码加载，既保留独立模块结构，也不触碰根目录。
 */
async function loadAgentEngine() {
  if (typeof vm.SourceTextModule !== 'function') {
    // 非 AppContainer（本地/测试子进程）可直接动态 import；不会触碰根目录限制。
    const mod = await import(new URL('./agent-engine/index.mjs', import.meta.url));
    return { createAgentEngine: mod.createAgentEngine, createBridgeModelClient: mod.createBridgeModelClient };
  }
  const context = vm.createContext({ console, Buffer, process, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder });
  const cache = new Map();
  const builtinCache = new Map();
  async function builtin(specifier) {
    if (builtinCache.has(specifier)) return builtinCache.get(specifier);
    const ns = await import(specifier);
    const names = Object.keys(ns).filter((k) => k !== 'default');
    const mod = new vm.SyntheticModule([...names, 'default'], function () {
      for (const name of names) this.setExport(name, ns[name]);
      this.setExport('default', ns.default ?? ns);
    }, { context, identifier: specifier });
    await mod.link(() => {});
    await mod.evaluate();
    builtinCache.set(specifier, mod);
    return mod;
  }
  async function load(file) {
    const abs = path.resolve(file);
    if (cache.has(abs)) return cache.get(abs);
    const source = fs.readFileSync(abs, 'utf8');
    const mod = new vm.SourceTextModule(source, { context, identifier: `file:///${abs.replace(/\\/g, '/')}` });
    cache.set(abs, mod);
    await mod.link(async (specifier) => {
      if (specifier.startsWith('node:')) return builtin(specifier);
      const resolved = path.resolve(path.dirname(abs), specifier);
      return load(resolved);
    });
    await mod.evaluate();
    return mod;
  }
  const engine = await load(path.join(workspace, 'agent-engine', 'engine', 'agent-engine.mjs'));
  const modelClient = await load(path.join(workspace, 'agent-engine', 'model', 'model-client.mjs'));
  return { createAgentEngine: engine.namespace.createAgentEngine, createBridgeModelClient: modelClient.namespace.createBridgeModelClient };
}

let messageCounter = 0;
const pending = new Map();
const activeRequests = new Set();
let activeRun = null;
let cancelRequested = false;
let cancelController = new AbortController();

function send(type, { runId = activeRun?.runId ?? null, requestId = null, payload = {} } = {}) {
  messageCounter += 1;
  process.stdout.write(`${JSON.stringify({
    protocolVersion: PROTOCOL_VERSION, messageId: `w-${process.pid}-${messageCounter}`,
    requestId, runId, type, payload,
  })}\n`);
}

function request(type, payload, timeoutMs = 30000, requestIdOverride = null) {
  if (cancelRequested) {
    return Promise.reject(Object.assign(new Error('Run 已取消，拒绝新请求'), { code: 'RUN_CANCELLED' }));
  }
  const requestId = requestIdOverride ?? `req-${crypto.randomBytes(8).toString('hex')}`;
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

function verifyInstalledEngine(agentContext) {
  const manifestPath = path.join(workspace, 'installed-engine-manifest.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch { throw Object.assign(new Error('Engine 安装清单缺失'), { code: 'ENGINE_BUNDLE_MANIFEST_MISSING' }); }
  if (!manifest || typeof manifest.files !== 'object' || typeof manifest.agentFilesHash !== 'string') {
    throw Object.assign(new Error('Engine 安装清单非法'), { code: 'ENGINE_BUNDLE_MANIFEST_INVALID' });
  }
  const entries = {};
  for (const rel of Object.keys(manifest.files).sort()) {
    if (!rel.startsWith('src/agent-engine/')) throw Object.assign(new Error('Engine 清单路径非法'), { code: 'ENGINE_BUNDLE_MANIFEST_INVALID' });
    const relPath = rel.slice('src/agent-engine/'.length);
    if (relPath.split(/[\\/]/).some((p) => p === '..' || p === '' || p === '.')) {
      throw Object.assign(new Error('Engine 清单路径穿越'), { code: 'ENGINE_BUNDLE_MANIFEST_INVALID' });
    }
    const abs = path.join(workspace, 'agent-engine', relPath);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) throw Object.assign(new Error('Engine 安装文件非法'), { code: 'ENGINE_BUNDLE_MANIFEST_INVALID' });
    const hash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    if (hash !== manifest.files[rel]) throw Object.assign(new Error('Engine 安装文件 Hash 不一致'), { code: 'ENGINE_BUNDLE_HASH_MISMATCH' });
    entries[rel] = hash;
  }
  const computed = crypto.createHash('sha256').update(JSON.stringify({ version: manifest.version, entries })).digest('hex');
  if (computed !== manifest.agentFilesHash) throw Object.assign(new Error('Engine 安装整体 Hash 不一致'), { code: 'ENGINE_BUNDLE_HASH_MISMATCH' });
  if (agentContext.engineAgentFilesHash && computed !== agentContext.engineAgentFilesHash) {
    throw Object.assign(new Error('Engine 安装 Hash 与 Parent Launch Context 不一致'), { code: 'ENGINE_BUNDLE_HASH_MISMATCH' });
  }
  return { verified: true, agentFilesHash: computed };
}

async function executeRun(payload) {
  const text = String(payload?.text ?? '');
  const agentContext = payload?.agentContext && typeof payload.agentContext === 'object' ? payload.agentContext : {};
  const providerId = String(payload?.providerId ?? payload?.modelConfig?.providerId ?? '');
  if (!providerId) throw Object.assign(new Error('缺少 providerId'), { code: 'PROVIDER_REQUIRED' });
  const budget = payload?.budget ?? {};
  verifyInstalledEngine(agentContext);
  const toolIds = Array.isArray(agentContext.allowedToolIds) ? agentContext.allowedToolIds
    : (Array.isArray(agentContext.allowedTools) ? agentContext.allowedTools : []);
  const tools = toolIds.map((toolId) => ({ toolId }));
  const { createAgentEngine, createBridgeModelClient } = await loadAgentEngine();
  const modelClient = createBridgeModelClient({ request, providerId });
  const toolInvoker = async ({ toolId, args, cancellable, toolCallId }) => {
    const toolResponse = await request('bridge.tool.request', {
      toolId, args: args ?? {}, toolCallId, ...(cancellable === false ? { cancellable: false } : {}),
    }, 30000);
    return toolResponse;
  };
  const checkpoint = async (cp) => {
    const res = await request('bridge.checkpoint', { checkpoint: cp }, 15000);
    if (!res || res.ok !== true) {
      throw Object.assign(new Error(res?.message ?? 'Checkpoint 持久化失败'), {
        code: res?.errorCode ?? 'CHECKPOINT_PERSIST_FAILED', outcomeUnknown: true,
      });
    }
  };
  const toolReconcile = async ({ toolCallId, invocationId, toolId }) => {
    const res = await request('bridge.tool.reconcile', { toolCallId, invocationId, toolId }, 15000);
    if (!res || res.state === 'error') {
      throw Object.assign(new Error(res?.errorCode ?? 'TOOL_RECONCILE_FAILED'), { code: 'TOOL_RECONCILE_FAILED' });
    }
    return res;
  };
  const engine = createAgentEngine({
    modelClient, toolInvoker, tools, toolReconcile,
    limits: {
      maxAgentTurns: budget.maxAgentTurns,
      maxModelRequests: budget.maxModelRequests,
      maxToolInvocations: budget.maxToolInvocations,
      maxWallClockMs: budget.maxWallClockMs,
      maxOutputTokens: budget.maxOutputTokens,
    },
    onEvent: (event) => send('run.event', { payload: { kind: 'agent_event', event } }),
    checkpoint,
    engineBuildHash: agentContext.engineBuildHash ?? null,
  });
  const result = await engine.run({
    runId: activeRun?.runId ?? null,
    sessionId: agentContext.sessionId ?? null,
    task: {
      objective: text,
      workId: agentContext.workId ?? null,
      allowedSources: Array.isArray(agentContext.allowedSourceIds) ? agentContext.allowedSourceIds
        : (Array.isArray(agentContext.allowedSources) ? agentContext.allowedSources : []),
      allowedTools: tools.map((t) => t.toolId),
    },
    agent: {
      principalId: agentContext.principalId ?? null,
      committeeId: agentContext.committeeId ?? null,
      membershipId: agentContext.membershipId ?? null,
      mandateIds: agentContext.mandateIds ?? [],
    },
    sources: Array.isArray(agentContext.sources) ? agentContext.sources : [],
    history: Array.isArray(agentContext.history) ? agentContext.history : [],
    budget: { ...budget, deadlineAt: budget.deadlineAt ?? null },
    signal: cancelController.signal,
  });
  const artifact = writeArtifact('result.md', [
    '# Committee Native Agent Result', '', result.text ?? '',
    '', '---',
    `status: ${result.status}`,
    `turns: ${result.turn ?? 0}`,
    `modelRequests: ${result.modelRequests ?? 0}`,
    `toolInvocations: ${result.toolInvocations ?? 0}`,
  ].join('\n'));
  return result.status === 'completed'
    ? { status: 'completed', text: result.text ?? '', usage: null, toolCalls: result.toolInvocations ?? 0, modelCalls: result.modelRequests ?? 0, artifacts: [artifact], engineStatus: result.status }
    : { ...result, status: result.status, artifacts: [artifact], engineStatus: result.status };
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
  if (waiter && ['bridge.model.response', 'bridge.tool.response', 'bridge.checkpoint.response', 'bridge.tool.reconcile.response'].includes(message.type)) {
    pending.delete(correlationId); activeRequests.delete(correlationId); clearTimeout(waiter.timer);
    waiter.resolve(message.payload ?? {}); return;
  }
  switch (message.type) {
    case 'bridge.hello':
      send('bridge.ready', { payload: { workerVersion: 'poc12.3-native-agent-engine-v1', pid: process.pid } });
      return;
    case 'run.start': {
      if (activeRun) { send('run.failed', { payload: { errorCode: 'WORKER_ALREADY_RUNNING' } }); return; }
      activeRun = {
        runId: message.payload?.runId ?? message.runId, proof: message.payload?.proof ?? null,
        committeeId: message.payload?.invocationContext?.committeeId ?? null,
      };
      cancelRequested = false; cancelController = new AbortController();
      send('run.accepted', { payload: { workerPid: process.pid, engine: 'committee-native-agent-engine' } });
      try {
        const result = await executeRun(message.payload ?? {});
        if (result.status === 'completed') {
          finish('run.completed', { result: { text: result.text, usage: null, toolCalls: result.toolCalls, modelCalls: result.modelCalls }, artifacts: result.artifacts });
        } else if (result.status === 'cancelled') {
          // cancel 已由 run.cancel 处理
        } else {
          finish('run.failed', {
            errorCode: result.errorCode ?? 'WORKER_EXECUTION_FAILED',
            message: String(result.message ?? '').slice(0, 500),
            outcomeUnknown: result.status === 'outcome_unknown',
          });
        }
      } catch (error) {
        if (cancelRequested || error?.code === 'RUN_CANCELLED' || error?.code === 'AGENT_CANCELLED') return;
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
      try { cancelController.abort(new Error('RUN_CANCELLED')); } catch { /* ignore */ }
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

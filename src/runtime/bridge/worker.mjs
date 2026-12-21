#!/usr/bin/env node
// my-agent Bridge Worker（POC-04）。
//
// 这是**独立子进程**，不是 Committee 进程的一部分。
//
// 它做三件事，且只做三件事：
// 1. 通过 JSONL 协议与 Parent 握手。
// 2. 直接调用 my-agent 的 runCoordinator，并显式传入**只含一个工具**的 runtime。
// 3. 把模型的 committee_tool_invoke 请求转发给 Parent，等 Parent 用 Tool Gateway 处理。
//
// 刻意不做：
// - 不调用 createHostService（它会自动挂 ChildRunManager）
// - 不调用 createRuntime（它会加载 my-agent 全套原生工具与 MCP）
// - 不创建 ChildRunManager
// - 不连接任何 MCP Server
// - 不读写 my-agent 的既有成员目录
//
// stdout 只允许协议 JSONL；所有日志走 stderr。

import { pathToFileURL } from 'node:url';
import { createLineDecoder, makeMessage, encodeMessage, BRIDGE_PROTOCOL_VERSION } from './protocol.mjs';

const PROTOCOL = BRIDGE_PROTOCOL_VERSION;

/** 只允许这一个工具名出现在模型可见列表里。 */
export const PROXY_TOOL_NAME = 'committee_tool_invoke';

function logToStderr(...args) {
  process.stderr.write(`[bridge-worker] ${args.map(String).join(' ')}\n`);
}

function writeMessage(message) {
  process.stdout.write(encodeMessage(message));
}

/**
 * 构造唯一的 Gateway Proxy 工具定义。
 *
 * 参数严格限定为 { toolId, args, resource }，不接受任意字段。
 */
export function createGatewayProxyTool({ callParent }) {
  return {
    name: PROXY_TOOL_NAME,
    description: [
      '通过委员会 Tool Gateway 执行一次工具调用。',
      '这是本运行中唯一可用的工具：所有副作用都必须经过组织授权与技术门禁。',
      '参数：toolId（工具 ID）、args（工具参数对象）、resource（资源描述，含 type 与 id）。',
    ].join(''),
    parameters: {
      type: 'object',
      required: ['toolId'],
      properties: {
        toolId: { type: 'string', description: '要调用的工具 ID，例如 demo.read' },
        args: { type: 'object', description: '工具参数对象' },
        resource: {
          type: 'object',
          description: '资源描述，例如 { "type": "demo", "id": "doc-1" }',
          properties: {
            type: { type: 'string' },
            id: { type: 'string' },
            dataDomains: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    execute: async (input) => {
      const toolId = input?.toolId;
      if (typeof toolId !== 'string' || toolId === '') {
        return { ok: false, error: 'toolId 必须是非空字符串', reasonCodes: ['PROXY_INVALID_TOOL_ID'] };
      }
      // 只转发白名单字段，不把整个 input 原样带过去
      const forwarded = {
        toolId,
        args: input?.args && typeof input.args === 'object' ? input.args : {},
        resource: input?.resource && typeof input.resource === 'object' ? input.resource : null,
      };
      return callParent(forwarded);
    },
  };
}

/**
 * Worker 主循环。
 *
 * 注意：这个函数不直接 import my-agent；它接收一个 loadRunCoordinator 函数，
 * 便于在测试里替换，也便于把 my-agent 路径校验集中在 Adapter 侧。
 */
export async function runWorker({
  loadRunCoordinator,
  loadModelClient,
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
} = {}) {
  const state = {
    ready: false,
    runId: null,
    proof: null,
    invocationContext: null,
    modelConfig: null,
    pendingToolCalls: new Map(),
    aborted: false,
  };

  let nextToolRequestSeq = 0;

  function emit(type, payload = {}, runId = state.runId) {
    const message = makeMessage({ type, runId, payload });
    output.write(encodeMessage(message));
    return message;
  }

  /** 把工具请求发给 Parent 并等待响应。 */
  function callParent(request) {
    return new Promise((resolve, reject) => {
      nextToolRequestSeq += 1;
      const requestId = `tool-req-${nextToolRequestSeq}`;
      state.pendingToolCalls.set(requestId, { resolve, reject });
      emit('bridge.tool.request', {
        requestId,
        toolId: request.toolId,
        args: request.args,
        resource: request.resource,
        proof: state.proof,
        runId: state.runId,
      });
    });
  }

  async function handleRunStart(msg) {
    if (state.runId !== null) {
      emit('run.failed', { errorCode: 'WORKER_ALREADY_RUNNING' });
      return;
    }
    const payload = msg.payload ?? {};
    const runId = msg.runId ?? payload.runId;
    if (typeof runId !== 'string' || runId === '') {
      emit('run.failed', { errorCode: 'WORKER_MISSING_RUN_ID' });
      return;
    }
    state.runId = runId;
    state.proof = payload.proof ?? null;
    state.invocationContext = payload.invocationContext ?? null;
    state.modelConfig = payload.modelConfig ?? null;

    try {
      const runCoordinator = await loadRunCoordinator();
      const createModelClient = await loadModelClient();

      // 唯一工具：Gateway Proxy
      const proxyTool = createGatewayProxyTool({ callParent });
      const runtime = { tools: [proxyTool] };

      // 模型客户端：指向 Parent 指定的 loopback fixture（测试）或配置端点
      const client = createModelClient({
        config: {
          baseUrl: state.modelConfig.baseUrl,
          apiKey: state.modelConfig.apiKey ?? 'local-test',
          model: state.modelConfig.model,
          maxTokens: state.modelConfig.maxTokens ?? 512,
          temperature: 0,
        },
      });

      emit('run.accepted', { accepted: true });

      const result = await runCoordinator({
        member: { id: `committee-${runId}`, name: 'Committee Runtime' },
        memberDir: payload.memberDir,
        sessionId: payload.sessionId ?? `sess-${runId}`,
        text: payload.text ?? '',
        emit: (event) => {
          // 只转发必要事件；不转发 thinking/正文全文
          if (event?.type === 'status') {
            emit('run.event', { kind: 'progress', status: event.phase ?? null });
          }
        },
        signal: state.abortController?.signal,
        llm: {
          baseUrl: state.modelConfig.baseUrl,
          apiKey: state.modelConfig.apiKey ?? 'local-test',
          model: state.modelConfig.model,
          maxTokens: state.modelConfig.maxTokens ?? 512,
          temperature: 0,
        },
        runtime,
        // 关键：不传 childRunManager，杜绝 child_run 工具注入
        childRunManager: null,
        llmClient: client,
      });

      emit('run.completed', {
        result: {
          text: typeof result === 'string' ? result : (result?.text ?? JSON.stringify(result ?? null)),
        },
      });
    } catch (error) {
      const code = error?.code ?? 'WORKER_RUN_FAILED';
      // 无法判断是否已产生副作用时，交给 Parent 决定 outcome_unknown
      emit('run.failed', { errorCode: String(code).slice(0, 120), message: String(error?.message ?? error).slice(0, 500) });
    } finally {
      state.runId = null;
      state.proof = null;
    }
  }

  function handleToolResponse(msg) {
    const requestId = msg.payload?.requestId;
    const pending = state.pendingToolCalls.get(requestId);
    if (!pending) return; // 未知 requestId：忽略（可能是重复响应）
    state.pendingToolCalls.delete(requestId);
    if (msg.payload?.ok === true) {
      pending.resolve(msg.payload.result ?? null);
    } else {
      pending.resolve({
        ok: false,
        error: msg.payload?.error ?? '工具调用被拒绝',
        reasonCodes: msg.payload?.reasonCodes ?? [],
      });
    }
  }

  function handleCancel() {
    state.aborted = true;
    try { state.abortController?.abort(); } catch { /* 忽略 */ }
    emit('run.cancelled', { cancelled: true });
  }

  const decoder = createLineDecoder({
    onMessage: (msg) => {
      try {
        switch (msg.type) {
          case 'bridge.hello':
            state.ready = true;
            emit('bridge.ready', { protocolVersion: PROTOCOL, pid: process.pid });
            break;
          case 'run.start':
            void handleRunStart(msg);
            break;
          case 'bridge.tool.response':
            handleToolResponse(msg);
            break;
          case 'run.cancel':
            handleCancel();
            break;
          case 'bridge.shutdown':
            output.end();
            break;
          default:
            emit('bridge.error', { errorCode: 'WORKER_UNEXPECTED_MESSAGE', type: msg.type });
            break;
        }
      } catch (error) {
        emit('bridge.error', {
          errorCode: 'WORKER_HANDLER_FAILED',
          message: String(error?.message ?? error).slice(0, 300),
        });
      }
    },
    onError: (error) => {
      emit('bridge.error', {
        errorCode: error?.code ?? 'BRIDGE_MALFORMED_MESSAGE',
        message: String(error?.message ?? error).slice(0, 300),
      });
    },
  });

  input.setEncoding('utf8');
  input.on('data', (chunk) => decoder.push(chunk));
  input.on('end', () => decoder.flush());

  return { state, decoder };
}

// 直接运行时的入口。
// 注意：import.meta.url 是百分号编码的 file URL（例如 %7E 代表 ~），
// 不能直接与 argv[1] 的原始路径字符串比较；必须用 pathToFileURL 归一化。
const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  const myAgentRoot = process.env.COMMITTEE_MY_AGENT_ROOT;
  if (!myAgentRoot) {
    logToStderr('缺少 COMMITTEE_MY_AGENT_ROOT');
    process.exit(2);
  }
  const coordinatorUrl = new URL(`file://${myAgentRoot.replace(/\\/g, '/')}/kernel/runtime/run-coordinator.mjs`);
  const modelClientUrl = new URL(`file://${myAgentRoot.replace(/\\/g, '/')}/kernel/model-client/index.mjs`);

  runWorker({
    loadRunCoordinator: async () => (await import(coordinatorUrl.href)).runCoordinator,
    loadModelClient: async () => (await import(modelClientUrl.href)).createModelClient,
  }).catch((error) => {
    logToStderr('worker 启动失败:', error?.message ?? error);
    process.exit(1);
  });
}

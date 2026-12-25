// Committee Native Agent Loop：真正多轮模型 / 工具循环。
import crypto from 'node:crypto';
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';
import { createExecutionStateMachine } from './execution-state-machine.mjs';
import { createTurnController } from './turn-controller.mjs';
import { parseAction } from '../model/structured-output-parser.mjs';
import { validateToolCall } from '../tools/tool-call-validator.mjs';
import { normalizeToolResult } from '../tools/tool-result-normalizer.mjs';

const DEFAULT_LIMITS = Object.freeze({
  maxAgentTurns: 16, maxModelRequests: 16, maxToolInvocations: 32, maxWallClockMs: 120000,
  maxOutputTokens: 1024,
});

export function createAgentLoop({
  modelClient, toolInvoker, contextBuilder, toolRegistry,
  limits = {}, now = () => Date.now(), onEvent = () => {}, checkpoint = async () => {},
} = {}) {
  if (!modelClient || !toolInvoker || !contextBuilder) throw new AgentEngineError('AgentLoop 缺少 modelClient/toolInvoker/contextBuilder', { code: ENGINE_ERROR.INVALID_ACTION });
  const cfg = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(limits ?? {})) {
    if (value !== undefined && value !== null) cfg[key] = value;
  }
  const turnController = createTurnController({ now });

  async function run({ runId, sessionId, task, agent = {}, sources = [], history = [], budget = {}, signal = null, engineBuildHash = null, resumeFrom = null } = {}) {
    const state = createExecutionStateMachine();
    const startedAt = now();
    const deadlineAt = Number.isFinite(budget.deadlineAt) ? budget.deadlineAt : startedAt + Math.min(Number(budget.maxWallClockMs ?? cfg.maxWallClockMs), cfg.maxWallClockMs);
    const maxTurns = Math.min(Number(budget.maxAgentTurns ?? cfg.maxAgentTurns), cfg.maxAgentTurns);
    const maxModelRequests = Math.min(Number(budget.maxModelRequests ?? cfg.maxModelRequests), cfg.maxModelRequests);
    const maxToolInvocations = Math.min(Number(budget.maxToolInvocations ?? cfg.maxToolInvocations), cfg.maxToolInvocations);
    const emitted = [];
    let turn = Number(resumeFrom?.turn ?? 0);
    let modelRequests = Array.isArray(resumeFrom?.settledModelRequestIds) ? resumeFrom.settledModelRequestIds.length : 0;
    let toolInvocations = Array.isArray(resumeFrom?.completedToolCallIds) ? resumeFrom.completedToolCallIds.length : 0;
    const toolResults = [...(resumeFrom?.toolResults ?? [])];
    const completedToolCallIds = [...(resumeFrom?.completedToolCallIds ?? [])];
    const toolInvocationRefs = [...(resumeFrom?.toolInvocationRefs ?? [])];
    const settledModelRequestIds = [...(resumeFrom?.settledModelRequestIds ?? [])];
    let unsettledModelRequestIds = [];
    const pendingToolInvocationIds = [];
    const conversation = [...(resumeFrom?.conversation ?? history)];

    const emit = (eventType, payload = {}) => {
      const event = { eventType, sessionId, runId, payload, sequence: emitted.length + 1, at: new Date(now()).toISOString() };
      emitted.push(event); onEvent(event); return event;
    };
    const ensureAlive = () => {
      if (signal?.aborted) throw new AgentEngineError('Agent Run 已取消', { code: ENGINE_ERROR.CANCELLED });
      if (now() > deadlineAt) throw new AgentEngineError('Agent Run 超过 Deadline', { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
    };
    const saveCheckpoint = async (phase) => {
      const conversationHash = crypto.createHash('sha256').update(JSON.stringify(conversation)).digest('hex');
      await checkpoint({
        sessionId, runId, turn, state: state.state, conversationHash,
        conversationSnapshot: conversation.slice(-40).map((m) => ({ role: m.role, content: String(m.content ?? '').slice(0, 4000) })),
        completedToolCallIds: [...completedToolCallIds], toolInvocationRefs: [...toolInvocationRefs], toolResults: [...toolResults],
        settledModelRequestIds: [...settledModelRequestIds], unsettledRequestIds: [...unsettledModelRequestIds],
        pendingToolInvocationIds: [...pendingToolInvocationIds],
        budgetSnapshot: { maxModelRequests, maxToolInvocations, maxAgentTurns: maxTurns, deadlineAt },
        deadlineAt, engineBuildHash, phase,
      });
      emit('AgentCheckpointSaved', { phase, turn });
    };

    emit('AgentRunStarted', { task: task.objective, engineBuildHash });
    state.transition('context_building');
    let context = contextBuilder.build({ task, agent, allowedSources: task.allowedSources ?? [], sources, history: conversation, toolResults, remainingBudget: { maxModelRequests, maxToolInvocations } });
    emit('AgentContextBuilt', { contextHash: context.contextHash, sourceIds: context.sources.map((s) => s.sourceId), compressed: context.budget.compressed === true });
    state.transition('ready');
    await saveCheckpoint('ready');

    try {
      while (turn < maxTurns) {
        ensureAlive();
        if (modelRequests + 1 > maxModelRequests) throw new AgentEngineError(`达到模型请求预算 ${maxModelRequests}`, { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
        turn += 1; modelRequests += 1;
        const requestId = `mreq-${runId}-${turn}`;
        state.transition('model_requesting');
        unsettledModelRequestIds = [requestId];
        await saveCheckpoint('before_model_request');
        emit('AgentTurnStarted', { turn, modelRequests, requestId });
        emit('AgentModelRequestDispatched', { turn, requestIndex: modelRequests, requestId });
        let result;
        try {
          result = await turnController.runTurn({ turn, modelClient, messages: context.messages, maxOutputTokens: budget.maxOutputTokens ?? cfg.maxOutputTokens, signal, requestId });
        } catch (error) {
          if (error?.code === ENGINE_ERROR.CANCELLED || signal?.aborted) throw error;
          if (['MODEL_TIMEOUT', 'AGENT_MODEL_TIMEOUT', 'WORKER_REQUEST_TIMEOUT', 'BRIDGE_TIMEOUT', 'RUN_DEADLINE_EXCEEDED'].includes(error?.code)) {
            throw new AgentEngineError('模型请求超时', { code: ENGINE_ERROR.MODEL_TIMEOUT, cause: error });
          }
          throw new AgentEngineError(`模型请求失败：${error?.message ?? error}`, { code: ENGINE_ERROR.MODEL_FAILED, cause: error });
        }
        settledModelRequestIds.push(requestId);
        unsettledModelRequestIds = [];
        emit('AgentModelResponseReceived', { turn, requestId, finishReason: result.response.finishReason, usage: result.response.usage, parseError: result.parseError === true });
        await saveCheckpoint('after_model_response');
        const action = result.action;
        if (action.type === 'error') {
          emit('AgentActionParsed', { turn, action: 'error', errorCode: action.errorCode });
          throw new AgentEngineError(`模型返回非法 Action：${action.errorCode}`, { code: ENGINE_ERROR.INVALID_ACTION });
        }
        emit('AgentActionParsed', { turn, action: action.type, ...(action.toolId ? { toolId: action.toolId } : {}) });
        conversation.push({ role: 'assistant', content: JSON.stringify(action) });
        if (action.type === 'final') {
          state.transition('completed');
          await saveCheckpoint('completed');
          emit('AgentRunCompleted', { turn, modelRequests, toolInvocations, text: action.text });
          return { status: 'completed', text: action.text, turn, modelRequests, toolInvocations, toolResults, events: emitted, stateHistory: state.history };
        }
        if (action.type === 'yield') {
          // POC-12.4：Yield 尚无安全的 Supervisor 恢复语义，明确拒绝而不是伪装 completed。
          throw new AgentEngineError('Yield 在本阶段未开放（无安全恢复语义）', { code: 'AGENT_YIELD_UNSUPPORTED' });
        }
        if (action.type === 'continue') {
          state.transition('continuing');
          conversation.push({ role: 'user', content: 'Continue the task.' });
          context = contextBuilder.build({ task, agent, allowedSources: task.allowedSources ?? [], sources, history: conversation, toolResults, remainingBudget: { maxModelRequests: maxModelRequests - modelRequests, maxToolInvocations: maxToolInvocations - toolInvocations } });
          // 下一轮循环会把 continuing → model_requesting（合法转换）。
          continue;
        }
        if (action.type === 'tool_call') {
          if (toolInvocations >= maxToolInvocations) throw new AgentEngineError(`达到工具调用预算 ${maxToolInvocations}`, { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
          let call;
          try { call = validateToolCall(action, { registry: toolRegistry }); }
          catch (error) {
            emit('AgentToolCallRejected', { turn, toolId: action.toolId, errorCode: error.code ?? 'AGENT_TOOL_NOT_ALLOWED' });
            throw error;
          }
          const toolCallId = call.callId ?? `call-${turn}`;
          if (completedToolCallIds.includes(toolCallId)) {
            emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, ok: true, outcome: 'succeeded', replayed: true });
            state.transition('continuing');
            continue;
          }
          toolInvocations += 1;
          state.transition('awaiting_tool');
          pendingToolInvocationIds.push(toolCallId);
          await saveCheckpoint('before_tool_call');
          emit('AgentToolCallRequested', { turn, toolId: call.toolId, callId: toolCallId });
          let raw;
          try {
            raw = await toolInvoker({ toolId: call.toolId, args: call.args, toolCallId, signal, cancellable: call.cancellable !== false });
          } catch (error) {
            emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, ok: false, outcome: 'outcome_unknown' });
            throw new AgentEngineError(`工具执行结果未知：${error?.message ?? error}`, { code: ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN, cause: error });
          }
          const normalized = normalizeToolResult(raw);
          state.transition('processing_tool_result');
          if (normalized.outcomeUnknown) {
            emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId: normalized.invocationId ?? null, ok: false, outcome: 'outcome_unknown' });
            throw new AgentEngineError('工具执行 UNKNOWN，停止自动重试', { code: ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN });
          }
          if (!normalized.ok) {
            emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId: normalized.invocationId ?? null, ok: false, outcome: normalized.outcome });
            throw new AgentEngineError(`工具调用被拒绝：${normalized.reasonCodes.join(',') || normalized.outcome}`, { code: ENGINE_ERROR.TOOL_DENIED });
          }
          completedToolCallIds.push(toolCallId);
          if (normalized.invocationId) toolInvocationRefs.push(normalized.invocationId);
          pendingToolInvocationIds.splice(pendingToolInvocationIds.indexOf(toolCallId), 1);
          toolResults.push({ toolId: call.toolId, content: normalized.content });
          emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId: normalized.invocationId ?? null, ok: true, outcome: normalized.outcome });
          state.transition('continuing');
          context = contextBuilder.build({ task, agent, allowedSources: task.allowedSources ?? [], sources, history: conversation, toolResults, remainingBudget: { maxModelRequests: maxModelRequests - modelRequests, maxToolInvocations: maxToolInvocations - toolInvocations } });
          continue;
        }
        throw new AgentEngineError(`未处理 Action：${action.type}`, { code: ENGINE_ERROR.INVALID_ACTION });
      }
      throw new AgentEngineError(`达到最大 Turn 数 ${maxTurns}`, { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
    } catch (error) {
      if (error?.code === ENGINE_ERROR.CANCELLED || signal?.aborted) {
        if (!state.isTerminal()) state.transition('cancelled');
        emit('AgentRunCancelled', { reason: String(error?.message ?? 'cancelled') });
        return { status: 'cancelled', reason: String(error?.message ?? error), events: emitted, toolResults, turn, modelRequests, toolInvocations, stateHistory: state.history };
      }
      const unknown = [ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN, ENGINE_ERROR.MODEL_TIMEOUT].includes(error?.code);
      if (!state.isTerminal()) state.transition(unknown ? 'outcome_unknown' : 'failed');
      emit(unknown ? 'AgentRunOutcomeUnknown' : 'AgentRunFailed', { errorCode: error?.code ?? 'AGENT_ENGINE_ERROR', message: String(error?.message ?? error).slice(0, 500) });
      return { status: unknown ? 'outcome_unknown' : 'failed', errorCode: error?.code ?? 'AGENT_ENGINE_ERROR', message: String(error?.message ?? error), events: emitted, toolResults, turn, modelRequests, toolInvocations, stateHistory: state.history };
    }
  }

  return { run, parseAction };
}

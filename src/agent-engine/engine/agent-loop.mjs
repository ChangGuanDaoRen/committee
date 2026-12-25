// Committee Native Agent Loop（POC-12.5）：多轮模型 / 工具循环 + 可恢复 Action 事实。
//
// 恢复边界：
//   - 模型返回后，先把 Action Envelope 与 Conversation 写入 Checkpoint（action_persisted），
//     再应用 Action；
//   - Tool 结果写回后立即保存 after_tool_result Checkpoint，再进入下一轮；
//   - 恢复时从 pendingAction 继续，不重复调用已结算模型；
//   - 已完成 Tool 不重复执行；Journal 有结果时从 Parent 对账重建；
//   - UNKNOWN 一律 outcome_unknown，不自动重试。
import crypto from 'node:crypto';
import { canonicalJson } from '../contracts/canonical-json.mjs';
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

function sha256(value) { return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex'); }

export function createAgentLoop({
  modelClient, toolInvoker, contextBuilder, toolRegistry,
  limits = {}, now = () => Date.now(), onEvent = () => {}, checkpoint = async () => {},
  toolReconcile = null,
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
    const toolCallInvocations = [...(resumeFrom?.toolCallInvocations ?? [])];
    const settledModelRequestIds = [...(resumeFrom?.settledModelRequestIds ?? [])];
    let unsettledModelRequestIds = [];
    const pendingToolInvocationIds = [];
    const conversation = [...(resumeFrom?.conversation ?? history)];
    let pendingAction = resumeFrom?.pendingAction ? { ...resumeFrom.pendingAction } : null;
    if (pendingAction) turn = Math.max(turn, Number(pendingAction.turn ?? turn));
    let resumedFromStore = Boolean(resumeFrom);

    const emit = (eventType, payload = {}) => {
      const event = { eventType, sessionId, runId, payload, sequence: emitted.length + 1, at: new Date(now()).toISOString() };
      emitted.push(event);
      // 明确合同：onEvent 必须是同步持久化回调；返回 Promise 视为违约（不能静默丢事件）。
      const ret = onEvent(event);
      if (ret && typeof ret.then === 'function') {
        throw new AgentEngineError('onEvent 必须是同步持久化回调，不接受 Promise', { code: 'AGENT_EVENT_CALLBACK_ASYNC' });
      }
      return event;
    };
    const ensureAlive = () => {
      if (signal?.aborted) throw new AgentEngineError('Agent Run 已取消', { code: ENGINE_ERROR.CANCELLED });
      if (now() > deadlineAt) throw new AgentEngineError('Agent Run 超过 Deadline', { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
    };
    const saveCheckpoint = async (phase, extra = {}) => {
      const snapshot = conversation.map((m) => ({ role: m.role, content: String(m.content ?? '') }));
      const conversationHash = sha256(JSON.stringify(snapshot));
      const payload = {
        sessionId, runId, turn, state: state.state, conversationHash,
        conversationSnapshot: snapshot,
        agentPrincipalId: agent.principalId ?? null,
        membershipId: agent.membershipId ?? null,
        committeeId: agent.committeeId ?? null,
        workId: task.workId ?? null,
        completedToolCallIds: [...completedToolCallIds],
        toolInvocationRefs: [...toolInvocationRefs],
        toolCallInvocations: [...toolCallInvocations],
        toolResults: [...toolResults],
        settledModelRequestIds: [...settledModelRequestIds],
        unsettledRequestIds: [...unsettledModelRequestIds],
        pendingToolInvocationIds: [...pendingToolInvocationIds],
        pendingAction: extra.pendingAction !== undefined ? extra.pendingAction : pendingAction,
        actionSnapshot: extra.actionSnapshot ?? null,
        actionSnapshotId: extra.actionSnapshot?.snapshotId ?? null,
        actionHash: extra.actionSnapshot?.actionHash ?? null,
        responseHash: extra.actionSnapshot?.responseHash ?? null,
        budgetSnapshot: { maxModelRequests, maxToolInvocations, maxAgentTurns: maxTurns, deadlineAt },
        deadlineAt, engineBuildHash, phase,
      };
      await checkpoint(payload);
      emit('AgentCheckpointSaved', { phase, turn });
    };

    emit('AgentRunStarted', { task: task.objective, engineBuildHash, resumed: resumedFromStore });
    state.transition('context_building');
    let context = contextBuilder.build({
      task, agent, allowedSources: task.allowedSources ?? [], sources, history: conversation, toolResults,
      remainingBudget: { maxModelRequests, maxToolInvocations },
    });
    emit('AgentContextBuilt', { contextHash: context.contextHash, sourceIds: context.sources.map((s) => s.sourceId), compressed: context.budget.compressed === true });
    state.transition('ready');
    if (!pendingAction) await saveCheckpoint('ready');

    try {
      for (;;) {
        ensureAlive();
        // ---- A) 需要新模型请求（没有待处理 Action）----
        if (!pendingAction) {
          if (turn >= maxTurns) throw new AgentEngineError(`达到最大 Turn 数 ${maxTurns}`, { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
          if (modelRequests + 1 > maxModelRequests) throw new AgentEngineError(`达到模型请求预算 ${maxModelRequests}`, { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
          turn += 1; modelRequests += 1;
          const requestId = `mreq-${runId}-${turn}`;
          state.transition('model_requesting');
          unsettledModelRequestIds = [requestId];
          await saveCheckpoint('before_model_request', { pendingAction: null });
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
          const action = result.action;
          if (action.type === 'error') {
            settledModelRequestIds.push(requestId);
            unsettledModelRequestIds = [];
            emit('AgentModelResponseReceived', { turn, requestId, finishReason: result.response.finishReason, usage: result.response.usage, parseError: true });
            emit('AgentActionParsed', { turn, action: 'error', errorCode: action.errorCode });
            throw new AgentEngineError(`模型返回非法 Action：${action.errorCode}`, { code: ENGINE_ERROR.INVALID_ACTION });
          }
          // ---- B) 持久化响应 + Action Envelope，先落盘再应用 ----
          const responseHash = sha256(String(result.response?.text ?? ''));
          const actionHash = sha256(canonicalJson(action));
          const snapshotId = `act-${sha256(`${runId}:${requestId}`).slice(0, 20)}`;
          conversation.push({ role: 'assistant', content: JSON.stringify(action) });
          pendingAction = { requestId, turn, action, actionHash, snapshotId, responseHash };
          settledModelRequestIds.push(requestId);
          unsettledModelRequestIds = [];
          emit('AgentModelResponseReceived', { turn, requestId, finishReason: result.response.finishReason, usage: result.response.usage, parseError: false, responseHash });
          emit('AgentActionParsed', { turn, action: action.type, ...(action.toolId ? { toolId: action.toolId } : {}) });
          await saveCheckpoint('action_persisted', {
            pendingAction,
            actionSnapshot: {
              snapshotId, requestId, sessionId, runId, turn, action, actionHash, responseHash,
              engineBuildHash, usage: result.response.usage ?? null,
            },
          });
        }

        // ---- C) 应用 Action（幂等：恢复时同样从 pendingAction 进入）----
        const { action, requestId } = pendingAction;
        if (action.type === 'final') {
          state.transition('completed');
          pendingAction = null;
          await saveCheckpoint('completed', { pendingAction: null });
          emit('AgentRunCompleted', { turn, modelRequests, toolInvocations, text: action.text });
          return { status: 'completed', text: action.text, turn, modelRequests, toolInvocations, toolResults, events: emitted, stateHistory: state.history };
        }
        if (action.type === 'yield') {
          throw new AgentEngineError('Yield 在本阶段未开放（无安全恢复语义）', { code: 'AGENT_YIELD_UNSUPPORTED' });
        }
        if (action.type === 'continue') {
          state.transition('continuing');
          conversation.push({ role: 'user', content: 'Continue the task.' });
          pendingAction = null;
          await saveCheckpoint('after_continue', { pendingAction: null });
          context = contextBuilder.build({ task, agent, allowedSources: task.allowedSources ?? [], sources, history: conversation, toolResults, remainingBudget: { maxModelRequests: maxModelRequests - modelRequests, maxToolInvocations: maxToolInvocations - toolInvocations } });
          continue;
        }
        if (action.type === 'tool_call') {
          let call;
          try { call = validateToolCall(action, { registry: toolRegistry }); }
          catch (error) {
            emit('AgentToolCallRejected', { turn, toolId: action.toolId, errorCode: error.code ?? 'AGENT_TOOL_NOT_ALLOWED' });
            throw error;
          }
          const toolCallId = call.callId ?? `call-${turn}`;
          const invocationId = `inv-${runId}-${sha256(toolCallId).slice(0, 16)}`;
          if (completedToolCallIds.includes(toolCallId)) {
            emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId, ok: true, outcome: 'succeeded', replayed: true });
            pendingAction = null;
            state.transition('continuing');
            continue;
          }
          if (toolInvocations >= maxToolInvocations) throw new AgentEngineError(`达到工具调用预算 ${maxToolInvocations}`, { code: ENGINE_ERROR.BUDGET_EXHAUSTED });
          toolInvocations += 1;
          state.transition('awaiting_tool');
          if (!pendingToolInvocationIds.includes(toolCallId)) pendingToolInvocationIds.push(toolCallId);
          if (!toolCallInvocations.some((x) => x.toolCallId === toolCallId)) {
            toolCallInvocations.push({ toolCallId, invocationId });
          }
          await saveCheckpoint('before_tool_call', { pendingAction });
          emit('AgentToolCallRequested', { turn, toolId: call.toolId, callId: toolCallId, toolCallId, invocationId });

          let raw = null;
          let reconciled = false;
          if (resumedFromStore && typeof toolReconcile === 'function') {
            let rec = null;
            try { rec = await toolReconcile({ runId, toolCallId, invocationId, toolId: call.toolId }); }
            catch (error) {
              throw new AgentEngineError(`Tool Journal 对账失败：${error?.message ?? error}`, { code: ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN, cause: error });
            }
            if (rec?.state === 'succeeded') {
              raw = { ok: true, outcome: 'succeeded', invocationId: rec.invocationId ?? invocationId, result: rec.result };
              reconciled = true;
              emit('AgentToolReconciled', { turn, toolId: call.toolId, toolCallId, invocationId });
            } else if (rec?.state === 'unknown' || rec?.state === 'started') {
              emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId, ok: false, outcome: 'outcome_unknown' });
              throw new AgentEngineError('工具调用结果未知（Journal），停止自动重试', { code: ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN });
            } else if (rec?.state === 'failed' || rec?.state === 'denied' || rec?.state === 'rejected') {
              emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId, ok: false, outcome: rec.state });
              throw new AgentEngineError(`工具调用在 Journal 中为 ${rec.state}`, { code: ENGINE_ERROR.TOOL_DENIED });
            }
            // not_found：可继续正常调用（同一稳定 invocationId）
          }
          if (!reconciled) {
            try {
              raw = await toolInvoker({ toolId: call.toolId, args: call.args, toolCallId, invocationId, signal, cancellable: call.cancellable !== false });
            } catch (error) {
              emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId, ok: false, outcome: 'outcome_unknown' });
              throw new AgentEngineError(`工具执行结果未知：${error?.message ?? error}`, { code: ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN, cause: error });
            }
          }
          const normalized = normalizeToolResult(raw);
          state.transition('processing_tool_result');
          if (normalized.outcomeUnknown) {
            emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId: normalized.invocationId ?? invocationId, ok: false, outcome: 'outcome_unknown' });
            throw new AgentEngineError('工具执行 UNKNOWN，停止自动重试', { code: ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN });
          }
          if (!normalized.ok) {
            emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId: normalized.invocationId ?? invocationId, ok: false, outcome: normalized.outcome });
            throw new AgentEngineError(`工具调用被拒绝：${normalized.reasonCodes.join(',') || normalized.outcome}`, { code: ENGINE_ERROR.TOOL_DENIED });
          }
          const effectiveInvocationId = normalized.invocationId ?? invocationId;
          completedToolCallIds.push(toolCallId);
          if (effectiveInvocationId && !toolInvocationRefs.includes(effectiveInvocationId)) toolInvocationRefs.push(effectiveInvocationId);
          const idx = pendingToolInvocationIds.indexOf(toolCallId);
          if (idx >= 0) pendingToolInvocationIds.splice(idx, 1);
          toolResults.push({ toolId: call.toolId, toolCallId, invocationId: effectiveInvocationId, content: normalized.content });
          emit('AgentToolResultReceived', { turn, toolId: call.toolId, toolCallId, invocationId: effectiveInvocationId, ok: true, outcome: normalized.outcome });
          pendingAction = null;
          // 关键：Tool 结果完整落盘后才进入下一轮上下文
          await saveCheckpoint('after_tool_result', { pendingAction: null });
          state.transition('continuing');
          context = contextBuilder.build({ task, agent, allowedSources: task.allowedSources ?? [], sources, history: conversation, toolResults, remainingBudget: { maxModelRequests: maxModelRequests - modelRequests, maxToolInvocations: maxToolInvocations - toolInvocations } });
          continue;
        }
        throw new AgentEngineError(`未处理 Action：${action.type}`, { code: ENGINE_ERROR.INVALID_ACTION });
      }
    } catch (error) {
      if (error?.code === ENGINE_ERROR.CANCELLED || signal?.aborted) {
        if (!state.isTerminal()) state.transition('cancelled');
        emit('AgentRunCancelled', { reason: String(error?.message ?? 'cancelled') });
        return { status: 'cancelled', reason: String(error?.message ?? error), events: emitted, toolResults, turn, modelRequests, toolInvocations, stateHistory: state.history };
      }
      const unknown = [ENGINE_ERROR.TOOL_OUTCOME_UNKNOWN, ENGINE_ERROR.MODEL_TIMEOUT, 'CHECKPOINT_PERSIST_FAILED', 'AGENT_EVENT_CALLBACK_ASYNC'].includes(error?.code)
        || /Checkpoint|Snapshot/.test(String(error?.message ?? ''));
      if (!state.isTerminal()) state.transition(unknown ? 'outcome_unknown' : 'failed');
      emit(unknown ? 'AgentRunOutcomeUnknown' : 'AgentRunFailed', { errorCode: error?.code ?? 'AGENT_ENGINE_ERROR', message: String(error?.message ?? error).slice(0, 500) });
      return { status: unknown ? 'outcome_unknown' : 'failed', errorCode: error?.code ?? 'AGENT_ENGINE_ERROR', message: String(error?.message ?? error), events: emitted, toolResults, turn, modelRequests, toolInvocations, stateHistory: state.history };
    }
  }

  return { run, parseAction };
}

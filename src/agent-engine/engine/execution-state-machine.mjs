// Agent Execution State Machine。
// 非法转换一律拒绝；Agent 不能直接写最终状态（只能由 Turn Controller/Engine 推进）。
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

export const AGENT_STATES = Object.freeze([
  'created', 'context_building', 'ready', 'model_requesting', 'awaiting_tool',
  'processing_tool_result', 'continuing', 'completed', 'failed', 'cancelled', 'outcome_unknown',
]);

const TRANSITIONS = Object.freeze({
  created: ['context_building', 'failed', 'cancelled'],
  context_building: ['ready', 'failed', 'cancelled'],
  ready: ['model_requesting', 'awaiting_tool', 'processing_tool_result', 'continuing', 'completed', 'failed', 'cancelled'],
  model_requesting: ['awaiting_tool', 'processing_tool_result', 'continuing', 'completed', 'failed', 'cancelled', 'outcome_unknown'],
  awaiting_tool: ['processing_tool_result', 'failed', 'cancelled', 'outcome_unknown'],
  processing_tool_result: ['continuing', 'model_requesting', 'failed', 'cancelled', 'outcome_unknown'],
  continuing: ['model_requesting', 'failed', 'cancelled', 'outcome_unknown'],
  completed: [],
  failed: [],
  cancelled: [],
  outcome_unknown: [],
});

export function createExecutionStateMachine(initial = 'created') {
  let state = initial;
  const history = [{ from: null, to: initial, at: new Date().toISOString() }];
  return {
    get state() { return state; },
    get history() { return [...history]; },
    canTransition(to) { return (TRANSITIONS[state] ?? []).includes(to); },
    transition(to) {
      if (!AGENT_STATES.includes(to)) throw new AgentEngineError(`未知 Agent 状态：${to}`, { code: ENGINE_ERROR.STATE_TRANSITION_INVALID });
      if (!(TRANSITIONS[state] ?? []).includes(to)) {
        throw new AgentEngineError(`非法 Agent 状态转换：${state} → ${to}`, {
          code: ENGINE_ERROR.STATE_TRANSITION_INVALID, details: { from: state, to },
        });
      }
      const from = state; state = to;
      history.push({ from, to, at: new Date().toISOString() });
      return state;
    },
    isTerminal() { return ['completed', 'failed', 'cancelled', 'outcome_unknown'].includes(state); },
  };
}

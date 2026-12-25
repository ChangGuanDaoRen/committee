// Tool Call 校验：类型、字段、可信字段拒绝。
// Worker 侧拒绝只是第一道；Parent Tool Gateway 仍会再次验证。
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

const FORBIDDEN_ARG_KEYS = new Set([
  'principalId', 'principal_id', 'actorContext', 'membershipId', 'membership_id',
  'committeeId', 'committee_id', 'mandateId', 'mandateIds', 'mandate_id',
  'proof', 'authorization', 'authorizationDecision', 'sourceScope', 'resourceScope',
]);

export function validateToolCall(action, { registry } = {}) {
  if (!action || action.type !== 'tool_call') throw new AgentEngineError('不是工具调用 Action', { code: ENGINE_ERROR.INVALID_ACTION });
  if (registry) registry.require(action.toolId);
  const args = action.args ?? {};
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_ARG_KEYS.has(key)) {
      throw new AgentEngineError(`工具参数不允许字段 ${key}（可信上下文由 Parent 决定）`, {
        code: ENGINE_ERROR.TOOL_NOT_ALLOWED, details: { key },
      });
    }
  }
  return { toolId: action.toolId, args: { ...args }, ...(action.callId ? { callId: action.callId } : {}), ...(action.cancellable === false ? { cancellable: false } : {}) };
}

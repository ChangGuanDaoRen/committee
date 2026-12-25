// 严格 JSON Action Envelope 解析。
// 不走「解析失败就当作自然语言」的宽松路径：非法输出一律成为 error action，
// 由上层决定失败，而不是把任意文本当命令/工具调用。
import { ACTION_FIELDS, ACTION_TYPES, MAX_ACTION_TEXT_BYTES, MAX_TOOL_ARGS_BYTES, MAX_TOOL_ID_LENGTH } from '../contracts/engine-contracts.mjs';
import { AgentEngineError, ENGINE_ERROR } from '../contracts/engine-errors.mjs';

function byteLength(value) { return Buffer.byteLength(String(value ?? ''), 'utf8'); }

export function parseAction(text) {
  const raw = String(text ?? '').trim();
  if (raw === '') throw new AgentEngineError('模型输出为空，无法解析 Action', { code: ENGINE_ERROR.INVALID_ACTION });
  if (byteLength(raw) > MAX_ACTION_TEXT_BYTES) {
    throw new AgentEngineError('模型输出超过 Action 大小上限', { code: ENGINE_ERROR.ACTION_TOO_LARGE });
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (cause) {
    throw new AgentEngineError('模型输出不是合法 JSON Action Envelope', { code: ENGINE_ERROR.INVALID_ACTION, cause });
  }
  return validateAction(parsed);
}

export function validateAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw new AgentEngineError('Action 必须是对象', { code: ENGINE_ERROR.INVALID_ACTION });
  }
  const type = action.type;
  if (typeof type !== 'string' || !ACTION_TYPES.includes(type)) {
    throw new AgentEngineError(`未知 Action 类型：${String(type)}`, { code: ENGINE_ERROR.ACTION_UNKNOWN_TYPE });
  }
  const allowed = new Set(ACTION_FIELDS[type]);
  for (const key of Object.keys(action)) {
    if (!allowed.has(key)) {
      throw new AgentEngineError(`Action ${type} 含未知字段：${key}`, { code: ENGINE_ERROR.INVALID_ACTION, details: { field: key } });
    }
  }
  if (type === 'final') {
    if (typeof action.text !== 'string') throw new AgentEngineError('final.text 必须是字符串', { code: ENGINE_ERROR.INVALID_ACTION });
    if (byteLength(action.text) > MAX_ACTION_TEXT_BYTES) throw new AgentEngineError('final.text 超过大小上限', { code: ENGINE_ERROR.ACTION_TOO_LARGE });
    return { type, text: action.text };
  }
  if (type === 'tool_call') {
    if (typeof action.toolId !== 'string' || action.toolId.length === 0 || action.toolId.length > MAX_TOOL_ID_LENGTH) {
      throw new AgentEngineError('tool_call.toolId 非法', { code: ENGINE_ERROR.INVALID_ACTION });
    }
    if (!/^[A-Za-z0-9_.:-]+$/.test(action.toolId)) {
      throw new AgentEngineError('tool_call.toolId 含非法字符', { code: ENGINE_ERROR.INVALID_ACTION });
    }
    const args = action.args ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new AgentEngineError('tool_call.args 必须是对象', { code: ENGINE_ERROR.INVALID_ACTION });
    if (byteLength(JSON.stringify(args)) > MAX_TOOL_ARGS_BYTES) throw new AgentEngineError('tool_call.args 超过大小上限', { code: ENGINE_ERROR.ACTION_TOO_LARGE });
    if (action.callId !== undefined && (typeof action.callId !== 'string' || action.callId.length > 128)) {
      throw new AgentEngineError('tool_call.callId 非法', { code: ENGINE_ERROR.INVALID_ACTION });
    }
    return { type, toolId: action.toolId, args, ...(action.callId ? { callId: action.callId } : {}), ...(action.cancellable === false ? { cancellable: false } : {}) };
  }
  if (type === 'continue') {
    if (action.text !== undefined && typeof action.text !== 'string') throw new AgentEngineError('continue.text 必须是字符串', { code: ENGINE_ERROR.INVALID_ACTION });
    return { type, ...(action.text ? { text: action.text.slice(0, 4000) } : {}) };
  }
  if (type === 'yield') {
    if (action.reason !== undefined && typeof action.reason !== 'string') throw new AgentEngineError('yield.reason 必须是字符串', { code: ENGINE_ERROR.INVALID_ACTION });
    return { type, ...(action.reason ? { reason: action.reason.slice(0, 500) } : {}) };
  }
  if (typeof action.errorCode !== 'string' || action.errorCode.length === 0) {
    throw new AgentEngineError('error.errorCode 必须是非空字符串', { code: ENGINE_ERROR.INVALID_ACTION });
  }
  return { type, errorCode: action.errorCode.slice(0, 128), ...(action.message ? { message: String(action.message).slice(0, 1000) } : {}) };
}

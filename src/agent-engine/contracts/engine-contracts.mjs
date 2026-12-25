// Committee Native Agent Engine 的公开合同（版本号参与 Engine Registry）。
export const ENGINE_PROTOCOL_VERSION = 1;
export const MODEL_CLIENT_CONTRACT_VERSION = '1.0.0';
export const TOOL_GATEWAY_CONTRACT_VERSION = '1.0.0';
export const SESSION_SCHEMA_VERSION = 1;
export const CHECKPOINT_SCHEMA_VERSION = 1;

export const ACTION_TYPES = Object.freeze(['final', 'tool_call', 'continue', 'yield', 'error']);

/** 严格 Action Schema。拒绝未知字段，未来扩展必须提升协议版本。 */
export const ACTION_FIELDS = Object.freeze({
  final: ['type', 'text'],
  tool_call: ['type', 'toolId', 'args', 'callId', 'cancellable'],
  continue: ['type', 'text'],
  yield: ['type', 'reason'],
  error: ['type', 'errorCode', 'message'],
});

export const MAX_ACTION_TEXT_BYTES = 64 * 1024;
export const MAX_TOOL_ARGS_BYTES = 32 * 1024;
export const MAX_TOOL_ID_LENGTH = 128;

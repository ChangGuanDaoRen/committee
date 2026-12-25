// Bridge Protocol（POC-04）。
//
// Parent 与 Worker 之间的 JSONL 协议。
// 严格约束：
// - stdout 只允许协议 JSONL，普通日志走 stderr。
// - 每条消息必须有 protocolVersion / messageId / type。
// - 协议版本不符、未知类型、超大消息一律拒绝。
// - 重复 messageId 不重复处理。

export const BRIDGE_PROTOCOL_VERSION = 1;

/** 单条消息最大字节数（防止内存打爆）。 */
export const MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MB

/** 协议消息类型。 */
export const BRIDGE_MESSAGE_TYPES = Object.freeze([
  // 握手
  'bridge.hello',
  'bridge.ready',
  'bridge.shutdown',
  'bridge.error',
  // Run 生命周期
  'run.start',
  'run.accepted',
  'run.event',
  'run.completed',
  'run.failed',
  'run.cancel',
  'run.cancelled',
  'run.inspect',
  'run.result',
  // 工具代理
  'bridge.tool.request',
  'bridge.tool.response',
  'bridge.checkpoint',
  'bridge.checkpoint.response',
  'bridge.tool.reconcile',
  'bridge.tool.reconcile.response',
  // 模型代理（POC-12）：Worker 不直接联网，只向宿主 Broker 发请求
  'bridge.model.request',
  'bridge.model.response',
]);

export const BRIDGE_MESSAGE_TYPE_SET = new Set(BRIDGE_MESSAGE_TYPES);

export class BridgeError extends Error {
  constructor(message, { code = 'RUNTIME_BRIDGE_PROTOCOL_ERROR', details = null } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.details = details;
  }
}

export const BRIDGE_ERROR = Object.freeze({
  PROTOCOL_VERSION: 'BRIDGE_PROTOCOL_VERSION_MISMATCH',
  UNKNOWN_TYPE: 'BRIDGE_UNKNOWN_MESSAGE_TYPE',
  MALFORMED: 'BRIDGE_MALFORMED_MESSAGE',
  TOO_LARGE: 'BRIDGE_MESSAGE_TOO_LARGE',
  DUPLICATE: 'BRIDGE_DUPLICATE_MESSAGE',
  RUN_MISMATCH: 'BRIDGE_RUN_MISMATCH',
  PROOF_INVALID: 'BRIDGE_PROOF_INVALID',
  TIMEOUT: 'BRIDGE_TIMEOUT',
  STDOUT_NOT_PROTOCOL: 'BRIDGE_STDOUT_NOT_PROTOCOL',
});

let messageCounter = 0;

/** 生成消息 ID。 */
export function newMessageId(prefix = 'msg') {
  messageCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${messageCounter.toString(36)}`;
}

/**
 * 构造一条协议消息。
 */
export function makeMessage({ type, runId = null, requestId = null, payload = {}, messageId = null }) {
  if (!BRIDGE_MESSAGE_TYPE_SET.has(type)) {
    throw new BridgeError(`未知消息类型：${String(type)}`, {
      code: BRIDGE_ERROR.UNKNOWN_TYPE, details: { type },
    });
  }
  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    messageId: messageId ?? newMessageId(type.replace(/\./g, '-')),
    requestId,
    runId,
    type,
    payload,
  };
}

/**
 * 序列化一条消息（单行 JSON）。
 */
export function encodeMessage(message) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new BridgeError(
      `消息超过上限 ${MAX_MESSAGE_BYTES} 字节`,
      { code: BRIDGE_ERROR.TOO_LARGE, details: { type: message?.type } },
    );
  }
  return `${line}\n`;
}

/**
 * 解析一行。严格校验，任何不合规都抛错。
 */
export function decodeMessage(line) {
  if (typeof line !== 'string') {
    throw new BridgeError('消息必须是字符串', { code: BRIDGE_ERROR.MALFORMED });
  }
  const trimmed = line.trim();
  if (trimmed === '') {
    throw new BridgeError('空消息', { code: BRIDGE_ERROR.MALFORMED });
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new BridgeError(`消息超过上限 ${MAX_MESSAGE_BYTES} 字节`, { code: BRIDGE_ERROR.TOO_LARGE });
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new BridgeError(`非法 JSON：${String(error?.message ?? error).slice(0, 120)}`, {
      code: BRIDGE_ERROR.MALFORMED,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeError('消息必须是 JSON 对象', { code: BRIDGE_ERROR.MALFORMED });
  }
  if (parsed.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
    throw new BridgeError(
      `协议版本不匹配：期望 ${BRIDGE_PROTOCOL_VERSION}，收到 ${JSON.stringify(parsed.protocolVersion)}`,
      { code: BRIDGE_ERROR.PROTOCOL_VERSION, details: { received: parsed.protocolVersion } },
    );
  }
  if (typeof parsed.type !== 'string' || !BRIDGE_MESSAGE_TYPE_SET.has(parsed.type)) {
    throw new BridgeError(`未知消息类型：${String(parsed.type)}`, {
      code: BRIDGE_ERROR.UNKNOWN_TYPE, details: { type: parsed.type },
    });
  }
  if (typeof parsed.messageId !== 'string' || parsed.messageId === '') {
    throw new BridgeError('消息缺少 messageId', { code: BRIDGE_ERROR.MALFORMED });
  }
  return parsed;
}

/**
 * 创建一个按行切分的解码器（处理 TCP/pipe 分片）。
 */
export function createLineDecoder({ onMessage, onError }) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      // 单行超过上限直接拒绝，避免无边界增长
      if (Buffer.byteLength(buffer, 'utf8') > MAX_MESSAGE_BYTES && !buffer.includes('\n')) {
        const err = new BridgeError('未结束的行超过上限', { code: BRIDGE_ERROR.TOO_LARGE });
        buffer = '';
        onError?.(err);
        return;
      }
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim() !== '') {
          try {
            onMessage?.(decodeMessage(line));
          } catch (error) {
            onError?.(error);
          }
        }
        index = buffer.indexOf('\n');
      }
    },
    flush() {
      if (buffer.trim() !== '') {
        try { onMessage?.(decodeMessage(buffer)); } catch (error) { onError?.(error); }
      }
      buffer = '';
    },
  };
}

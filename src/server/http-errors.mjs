// HTTP 错误与统一响应（POC-06）。
//
// 错误响应绝不返回：SQL 语句、服务器绝对路径、文件内容、内部异常堆栈、
// 数据库密钥、API Key、私有凭据。

export class HttpError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const HTTP_ERROR = Object.freeze({
  BAD_REQUEST: 'HTTP_BAD_REQUEST',
  UNAUTHORIZED: 'HTTP_UNAUTHORIZED',
  FORBIDDEN: 'HTTP_FORBIDDEN',
  NOT_FOUND: 'HTTP_NOT_FOUND',
  METHOD_NOT_ALLOWED: 'HTTP_METHOD_NOT_ALLOWED',
  PAYLOAD_TOO_LARGE: 'HTTP_PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'HTTP_UNSUPPORTED_MEDIA_TYPE',
  TOO_MANY_REQUESTS: 'HTTP_TOO_MANY_REQUESTS',
  INTERNAL: 'HTTP_INTERNAL',
  CSRF: 'HTTP_CSRF_INVALID',
  ORIGIN: 'HTTP_ORIGIN_REJECTED',
  HOST: 'HTTP_HOST_REJECTED',
});

/** 发送 JSON 响应。 */
export function sendJson(res, status, body, extraHeaders = {}) {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

/**
 * 发送错误响应。
 *
 * 只暴露稳定错误码与安全消息；不暴露内部细节。
 */
export function sendError(res, error, { requestId = null } = {}) {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  const code = error?.code ?? HTTP_ERROR.INTERNAL;
  // 内部错误统一文案，不泄漏实现细节
  const message = status >= 500
    ? '服务器内部错误'
    : (error?.message ?? '请求失败');
  sendJson(res, status, {
    error: { code, message, ...(requestId ? { requestId } : {}) },
  });
}

/** 包装 async handler，异常转成安全响应。 */
export function wrapHandler(fn) {
  return async (req, res, ctx) => {
    try {
      await fn(req, res, ctx);
    } catch (error) {
      // 记录到服务端日志（不含敏感信息），对外只返回安全摘要
      if (ctx?.logger) {
        ctx.logger.error(`handler failed: ${error?.code ?? 'UNKNOWN'}`, {
          requestId: ctx.requestId,
          // 只记错误码与消息前 200 字符，不记堆栈与路径
          message: String(error?.message ?? '').slice(0, 200),
        });
      }
      sendError(res, error, { requestId: ctx?.requestId });
    }
  };
}

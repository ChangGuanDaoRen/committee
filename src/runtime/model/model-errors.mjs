// Model Provider / Broker 稳定错误码（POC-12）。

export const MODEL_ERROR = Object.freeze({
  PROVIDER_NOT_FOUND: 'MODEL_PROVIDER_NOT_FOUND',
  PROVIDER_DISABLED: 'MODEL_PROVIDER_DISABLED',
  PROVIDER_NOT_ALLOWED: 'MODEL_PROVIDER_NOT_ALLOWED',
  REQUEST_INVALID: 'MODEL_REQUEST_INVALID',
  ENDPOINT_FORBIDDEN: 'MODEL_ENDPOINT_FORBIDDEN',
  BUDGET_EXCEEDED: 'MODEL_BUDGET_EXCEEDED',
  TIMEOUT: 'MODEL_TIMEOUT',
  PROVIDER_ERROR: 'MODEL_PROVIDER_ERROR',
  RESPONSE_TOO_LARGE: 'MODEL_RESPONSE_TOO_LARGE',
  RUN_NOT_ACTIVE: 'MODEL_RUN_NOT_ACTIVE',
  CREDENTIAL_MISSING: 'MODEL_CREDENTIAL_MISSING',
});

export class ModelError extends Error {
  constructor(message, { code = MODEL_ERROR.REQUEST_INVALID, details = null, cause = null } = {}) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

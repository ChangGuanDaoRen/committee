// 加密错误与稳定错误码（POC-07）。

export class CryptoError extends Error {
  constructor(message, { code = 'CRYPTO_ERROR', details = null, cause = null } = {}) {
    super(message);
    this.name = 'CryptoError';
    this.code = code;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

export const CRYPTO_ERROR = Object.freeze({
  INVALID_KEY: 'CRYPTO_INVALID_KEY',
  INVALID_FORMAT: 'CRYPTO_INVALID_FORMAT',
  UNSUPPORTED_VERSION: 'CRYPTO_UNSUPPORTED_VERSION',
  DECRYPT_FAILED: 'CRYPTO_DECRYPT_FAILED',
  TAG_MISMATCH: 'CRYPTO_TAG_MISMATCH',
  AAD_MISMATCH: 'CRYPTO_AAD_MISMATCH',
  KEY_NOT_FOUND: 'CRYPTO_KEY_NOT_FOUND',
  KEY_PROVIDER_LOCKED: 'CRYPTO_KEY_PROVIDER_LOCKED',
  KEY_PROVIDER_UNAVAILABLE: 'CRYPTO_KEY_PROVIDER_UNAVAILABLE',
  TEST_PROVIDER_IN_PRODUCTION: 'CRYPTO_TEST_PROVIDER_IN_PRODUCTION',
  ROTATION_INCOMPLETE: 'CRYPTO_ROTATION_INCOMPLETE',
  PLAINTEXT_DETECTED: 'CRYPTO_PLAINTEXT_DETECTED',
});

export function cryptoError(code, message, details = null) {
  return new CryptoError(message, { code, details });
}

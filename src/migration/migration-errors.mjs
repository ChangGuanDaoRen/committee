// Legacy 迁移错误与稳定错误码（POC-06）。

export class MigrationError extends Error {
  constructor(message, { code = 'MIGRATION_ERROR', details = null } = {}) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
    this.details = details;
  }
}

export const MIGRATION_ERROR = Object.freeze({
  SOURCE_UNKNOWN: 'MIGRATION_SOURCE_UNKNOWN',
  SOURCE_NOT_FOUND: 'MIGRATION_SOURCE_NOT_FOUND',
  SOURCE_NOT_DIRECTORY: 'MIGRATION_SOURCE_NOT_DIRECTORY',
  PATH_ESCAPE: 'MIGRATION_PATH_ESCAPE',
  INVALID_OPTION: 'MIGRATION_INVALID_OPTION',
  LIMIT_EXCEEDED: 'MIGRATION_LIMIT_EXCEEDED',
  IMPORT_NOT_IMPLEMENTED: 'MIGRATION_IMPORT_NOT_IMPLEMENTED',
});

export function migrationError(code, message, details = null) {
  return new MigrationError(message, { code, details });
}

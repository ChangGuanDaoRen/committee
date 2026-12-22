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

  // POC-08：审批与执行器
  IMPORT_LOCKED: 'MIGRATION_IMPORT_LOCKED',
  IMPORT_PATH_ESCAPE: 'MIGRATION_IMPORT_PATH_ESCAPE',
  APPROVAL_REQUIRED: 'MIGRATION_APPROVAL_REQUIRED',
  APPROVAL_INVALID: 'MIGRATION_APPROVAL_INVALID',
  APPROVAL_STALE: 'MIGRATION_APPROVAL_STALE',
  MANIFEST_TAMPERED: 'MIGRATION_MANIFEST_TAMPERED',
});

export function migrationError(code, message, details = null) {
  return new MigrationError(message, { code, details });
}

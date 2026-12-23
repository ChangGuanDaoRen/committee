// Obsidian CLI 适配层错误码（POC-10）。
//
// 所有错误都带稳定 code：调用方按 code 判断，不解析 message。

export class ObsidianCliError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ObsidianCliError';
    this.code = code;
    this.details = details;
  }
}

export const OBSIDIAN_CLI_ERROR = Object.freeze({
  // CLI 进程层
  CLI_UNAVAILABLE: 'OBSIDIAN_CLI_UNAVAILABLE',
  CLI_SPAWN_FAILED: 'OBSIDIAN_CLI_SPAWN_FAILED',
  CLI_TIMEOUT: 'OBSIDIAN_CLI_TIMEOUT',
  CLI_OUTPUT_TOO_LARGE: 'OBSIDIAN_CLI_OUTPUT_TOO_LARGE',
  CLI_NONZERO_EXIT: 'OBSIDIAN_CLI_NONZERO_EXIT',
  APP_UNAVAILABLE: 'OBSIDIAN_APP_UNAVAILABLE',
  CLI_INCOMPATIBLE: 'OBSIDIAN_CLI_INCOMPATIBLE',

  // 命令策略层
  COMMAND_REQUIRED: 'OBSIDIAN_CLI_COMMAND_REQUIRED',
  COMMAND_FORBIDDEN: 'OBSIDIAN_CLI_COMMAND_FORBIDDEN',
  COMMAND_NOT_ALLOWED: 'OBSIDIAN_CLI_COMMAND_NOT_ALLOWED',
  ARG_NOT_ALLOWED: 'OBSIDIAN_CLI_ARG_NOT_ALLOWED',
  ARG_REQUIRED: 'OBSIDIAN_CLI_ARG_REQUIRED',
  ARG_INVALID: 'OBSIDIAN_CLI_ARG_INVALID',
  PAYLOAD_TOO_LARGE: 'OBSIDIAN_CLI_PAYLOAD_TOO_LARGE',

  // Vault 与路径
  VAULT_REQUIRED: 'OBSIDIAN_VAULT_REQUIRED',
  VAULT_UNKNOWN: 'OBSIDIAN_VAULT_UNKNOWN',
  VAULT_AMBIGUOUS: 'OBSIDIAN_VAULT_AMBIGUOUS',
  PATH_INVALID: 'OBSIDIAN_PATH_INVALID',
  PATH_NOT_ALLOWED: 'OBSIDIAN_PATH_NOT_ALLOWED',

  // 文档级前置条件
  DOCUMENT_EXISTS: 'OBSIDIAN_DOCUMENT_EXISTS',
  DOCUMENT_MISSING: 'OBSIDIAN_DOCUMENT_MISSING',
  WRITE_NOT_ALLOWED: 'OBSIDIAN_WRITE_NOT_ALLOWED',
  VERSION_CONFLICT: 'OBSIDIAN_VERSION_CONFLICT',

  // 输出解析
  PARSE_FAILED: 'OBSIDIAN_PARSE_FAILED',
});

export function cliError(code, message, details = null) {
  return new ObsidianCliError(code, message, details);
}

/**
 * 把 CLI 的非零退出映射成错误码。
 * 官方 CLI 在应用未就绪时通常输出可识别的文本，这里只做保守分类。
 */
export function classifyCliFailure({ exitCode, stderr, stdout }) {
  void exitCode;
  const text = `${stderr ?? ''}\n${stdout ?? ''}`.toLowerCase();
  if (text.includes('not running') || text.includes('not connect') || text.includes('unable to connect')) {
    return OBSIDIAN_CLI_ERROR.APP_UNAVAILABLE;
  }
  if (text.includes('unknown command') || text.includes('unknown option')) {
    return OBSIDIAN_CLI_ERROR.CLI_INCOMPATIBLE;
  }
  return OBSIDIAN_CLI_ERROR.CLI_NONZERO_EXIT;
}

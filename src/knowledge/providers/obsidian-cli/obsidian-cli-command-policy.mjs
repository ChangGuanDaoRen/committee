// Obsidian CLI 命令策略（POC-10）。
//
// 白名单在代码里强制执行，不依赖提示词：
//   - 未登记命令 → 拒绝
//   - 未声明参数 → 拒绝
//   - 缺必填参数 → 拒绝
//   - 危险命令（delete/move/eval/command id/plugin/theme/sync...）→ 明确拒绝
//   - 所有正式操作必须显式指定 Vault
//   - 路径必须是 Vault 内精确相对路径（不接受 file= 名匹配、绝对路径、..）
//
// 写入内容经命令行参数传递，受 Windows 命令行长度限制，
// 因此有硬性字节上限，超限直接拒绝（不截断、不绕过 CLI）。

import { cliError, OBSIDIAN_CLI_ERROR } from './obsidian-cli-errors.mjs';

export const OBSIDIAN_CLI_POLICY_VERSION = 'poc-10-obsidian-cli-policy-v1';

/** CLI 写入内容上限（字节）。保守值，避免触 Windows 命令行长度限制。 */
export const MAX_OBSIDIAN_CLI_WRITE_BYTES = 8000;

/** 禁止与当前活动文件/Vault 相关的隐式参数。 */
const FORBIDDEN_FLAGS = new Set(['active', 'open', 'newtab', 'overwrite']);

/** 明确禁止的命令（普通 Agent 永不可达；部分本阶段也无实现）。 */
export const FORBIDDEN_COMMANDS = Object.freeze(new Set([
  'delete', 'move', 'rename', 'trash',
  'history', 'history:list', 'history:open', 'history:read', 'history:restore',
  'sync', 'sync:deleted', 'sync:history', 'sync:open', 'sync:read', 'sync:restore', 'sync:status',
  'plugin', 'plugin:disable', 'plugin:enable', 'plugin:install', 'plugin:reload', 'plugin:uninstall',
  'plugins', 'plugins:enabled', 'plugins:restrict',
  'theme', 'theme:install', 'theme:set', 'theme:uninstall', 'themes',
  'snippet:disable', 'snippet:enable', 'snippets', 'snippets:enabled',
  'reload', 'restart',
  'command', 'commands', 'hotkey', 'hotkeys',
  'eval', 'dev:cdp', 'dev:console', 'dev:css', 'dev:debug', 'dev:dom', 'dev:errors',
  'dev:mobile', 'dev:screenshot',
  'base:create', 'base:query', 'base:views', 'bases',
  'bookmark', 'bookmarks', 'open', 'search:open', 'recents', 'workspace',
  'diff', 'tab:open', 'tabs', 'template:insert',
]));

/**
 * 命令规格。
 *
 * vaultScoped=false 只用于全局元命令（version/help/vaults）。
 * 其余命令一律要求 vault=，杜绝「依赖当前活动 Vault」。
 */
const SPECS = Object.freeze({
  version: { vaultScoped: false, args: [], flags: [], required: [] },
  help: { vaultScoped: false, args: [], flags: [], required: [], positional: 1 },
  vaults: { vaultScoped: false, args: [], flags: ['verbose'], required: [] },

  vault: { args: ['info'], flags: [], required: [] },
  files: { args: ['folder', 'ext'], flags: ['total'], required: [] },
  folders: { args: ['folder'], flags: ['total'], required: [] },
  folder: { args: ['path', 'info'], flags: [], required: ['path'] },
  file: { args: ['path'], flags: [], required: ['path'] },
  read: { args: ['path'], flags: [], required: ['path'] },
  search: { args: ['query', 'path', 'limit', 'format'], flags: ['case', 'total'], required: ['query'] },
  'search:context': { args: ['query', 'path', 'limit', 'format'], flags: ['case'], required: ['query'] },
  backlinks: { args: ['path', 'format'], flags: ['counts', 'total'], required: ['path'] },
  links: { args: ['path'], flags: ['total'], required: ['path'] },
  unresolved: { args: ['format'], flags: ['total', 'counts', 'verbose'], required: [] },
  orphans: { args: [], flags: ['total', 'all'], required: [] },
  deadends: { args: [], flags: ['total', 'all'], required: [] },
  outline: { args: ['path', 'format'], flags: ['total'], required: ['path'] },
  tags: { args: ['format', 'sort'], flags: ['total', 'counts'], required: [] },
  tag: { args: ['name'], flags: ['total', 'verbose'], required: ['name'] },
  properties: { args: ['path', 'name', 'format', 'sort'], flags: ['total', 'counts'], required: [] },
  'property:read': { args: ['name', 'path'], flags: [], required: ['name', 'path'] },
  tasks: { args: ['path', 'status', 'format'], flags: ['total', 'done', 'todo', 'verbose'], required: [] },
  templates: { args: [], flags: ['total'], required: [] },
  'template:read': { args: ['name', 'title'], flags: ['resolve'], required: ['name'] },
  wordcount: { args: ['path'], flags: ['words', 'characters'], required: ['path'] },

  create: {
    args: ['path', 'content', 'template'], flags: ['raw'], required: ['path'], write: true,
    internalFlags: ['overwrite'],
  },
  append: { args: ['path', 'content', 'heading'], flags: ['raw', 'inline'], required: ['path', 'content'], write: true },
  prepend: { args: ['path', 'content', 'heading'], flags: ['raw', 'inline'], required: ['path', 'content'], write: true },
  'property:set': {
    args: ['path', 'name', 'value', 'type'], flags: [], required: ['path', 'name', 'value'], write: true,
  },
  'property:remove': { args: ['path', 'name'], flags: [], required: ['path', 'name'], write: true },
  task: {
    args: ['path', 'line', 'status'], flags: ['toggle', 'done', 'todo'], required: ['path', 'line'], write: true,
  },
  'daily:append': { args: ['content', 'heading'], flags: ['raw', 'inline'], required: ['content'], write: true },
  'daily:prepend': { args: ['content', 'heading'], flags: ['raw', 'inline'], required: ['content'], write: true },
});

export const ALLOWED_READ_COMMANDS = Object.freeze(
  Object.entries(SPECS).filter(([, s]) => !s.write).map(([k]) => k),
);
export const ALLOWED_WRITE_COMMANDS = Object.freeze(
  Object.entries(SPECS).filter(([, s]) => s.write).map(([k]) => k),
);

/** 能力探测要求的最小命令集合。 */
export const REQUIRED_COMMANDS = Object.freeze([
  'version', 'help', 'vaults', 'vault', 'files', 'read', 'search',
  'backlinks', 'links', 'unresolved', 'tags', 'properties',
  'create', 'append', 'property:set', 'property:remove',
]);

export function getCommandSpec(command) {
  return SPECS[command] ?? null;
}

/** 校验 Vault 名称：非空、无控制字符、长度受限。 */
export function validateVaultName(vault) {
  if (typeof vault !== 'string' || vault.trim() === '') {
    throw cliError(OBSIDIAN_CLI_ERROR.VAULT_REQUIRED, '必须显式指定 Vault（vault=<name>）');
  }
  if (vault.length > 200) {
    throw cliError(OBSIDIAN_CLI_ERROR.VAULT_REQUIRED, 'Vault 名称过长');
  }
  if (/[\u0000\r\n]/.test(vault)) {
    throw cliError(OBSIDIAN_CLI_ERROR.VAULT_REQUIRED, 'Vault 名称含非法字符');
  }
  return vault;
}

/**
 * 校验 Vault 内精确相对路径。
 *
 * 拒绝：绝对路径、反斜杠、盘符、`..`、`.` 段、控制字符、首尾空白、超长。
 */
export function validateRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw cliError(OBSIDIAN_CLI_ERROR.PATH_INVALID, '路径必须是非空字符串');
  }
  if (relativePath.length > 512) {
    throw cliError(OBSIDIAN_CLI_ERROR.PATH_INVALID, '路径过长（上限 512）');
  }
  if (/[\u0000\r\n]/.test(relativePath)) {
    throw cliError(OBSIDIAN_CLI_ERROR.PATH_INVALID, '路径含控制字符');
  }
  if (relativePath !== relativePath.trim()) {
    throw cliError(OBSIDIAN_CLI_ERROR.PATH_INVALID, '路径首尾不允许空白');
  }
  if (relativePath.includes('\\')) {
    throw cliError(OBSIDIAN_CLI_ERROR.PATH_INVALID, '路径必须使用 / 分隔（不接受反斜杠）');
  }
  if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath) || relativePath.startsWith('~')) {
    throw cliError(OBSIDIAN_CLI_ERROR.PATH_INVALID, '只接受 Vault 内相对路径（拒绝绝对路径）');
  }
  const segments = relativePath.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw cliError(OBSIDIAN_CLI_ERROR.PATH_INVALID, '路径不允许空段、. 或 ..');
  }
  return relativePath;
}

/**
 * 构造并校验 argv。
 *
 * @param {object} input
 * @param {string} input.command
 * @param {string} [input.vault] 正式操作必填
 * @param {object} [input.args] 键值参数（string）
 * @param {string[]} [input.flags] 布尔开关
 * @param {string[]} [input.internals] 仅内部流程可用的开关（如 overwrite）
 * @param {boolean} [input.allowWrite=false]
 * @param {boolean} [input.allowInternal=false]
 * @returns {{argv: string[], spec: object}}
 */
export function buildArgv({
  command, vault = null, args = {}, flags = [], internals = [],
  allowWrite = false, allowInternal = false, positional = null,
} = {}) {
  if (typeof command !== 'string' || command === '') {
    throw cliError(OBSIDIAN_CLI_ERROR.COMMAND_REQUIRED, '必须指定 CLI 命令');
  }
  if (FORBIDDEN_COMMANDS.has(command)) {
    throw cliError(
      OBSIDIAN_CLI_ERROR.COMMAND_FORBIDDEN,
      `命令被明确禁止：${command}`,
      { command },
    );
  }
  const spec = SPECS[command];
  if (!spec) {
    throw cliError(
      OBSIDIAN_CLI_ERROR.COMMAND_NOT_ALLOWED,
      `未登记的命令：${command}`,
      { command },
    );
  }
  if (spec.write && allowWrite !== true) {
    throw cliError(
      OBSIDIAN_CLI_ERROR.COMMAND_FORBIDDEN,
      `命令需要写入授权：${command}`,
      { command },
    );
  }

  const argv = [];
  if (spec.vaultScoped !== false) {
    argv.push(`vault=${validateVaultName(vault)}`);
  } else if (vault !== null) {
    // 全局命令不接受 vault 参数，避免混淆调用意图
    throw cliError(
      OBSIDIAN_CLI_ERROR.ARG_NOT_ALLOWED,
      `命令 ${command} 不接受 vault 参数`,
      { command },
    );
  }
  argv.push(command);

  const allowedArgs = new Set(spec.args);
  const allowedFlags = new Set([...(spec.flags ?? []), ...(spec.internalFlags ?? [])]);

  for (const [key, value] of Object.entries(args)) {
    if (!allowedArgs.has(key)) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.ARG_NOT_ALLOWED,
        `命令 ${command} 不接受参数：${key}`,
        { command, arg: key },
      );
    }
    if (typeof value !== 'string') {
      throw cliError(OBSIDIAN_CLI_ERROR.ARG_INVALID, `参数 ${key} 必须是字符串`, { command, arg: key });
    }
    // 控制字符规则分两类：
    //   content：正文允许 制表符/换行/回车（Markdown 必须有换行），其余 C0 控制字符拒绝。
    //     配合自动追加的 raw 开关，CLI 不会把反斜杠当转义序列解释，字节保持原样。
    //   其他参数（path/name/value/...）：一律不允许换行与控制字符。
    if (key === 'content') {
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
        throw cliError(
          OBSIDIAN_CLI_ERROR.ARG_INVALID,
          'content 含不允许的控制字符（仅允许 制表符/换行/回车）',
          { command, arg: key },
        );
      }
    } else if (/[\u0000-\u001F\u007F]/.test(value)) {
      throw cliError(OBSIDIAN_CLI_ERROR.ARG_INVALID, `参数 ${key} 含控制字符`, { command, arg: key });
    }
    if (key === 'value' && value.includes('\\')) {
      // property:set 的 value 没有 raw 开关，CLI 会把 \n 之类当转义序列解释。
      // 无法保证字节保真 → 拒绝，而不是让属性值被悄悄改写。
      throw cliError(
        OBSIDIAN_CLI_ERROR.ARG_INVALID,
        'property:set 的 value 不允许含反斜杠（CLI 会解释转义，无法保证原样写入）',
        { command, arg: key },
      );
    }
    if (key === 'path') validateRelativePath(value);
    if (key === 'content') {
      const bytes = Buffer.byteLength(value, 'utf8');
      if (bytes > MAX_OBSIDIAN_CLI_WRITE_BYTES) {
        throw cliError(
          OBSIDIAN_CLI_ERROR.PAYLOAD_TOO_LARGE,
          `写入内容 ${bytes} 字节超过上限 ${MAX_OBSIDIAN_CLI_WRITE_BYTES}`,
          { bytes, limit: MAX_OBSIDIAN_CLI_WRITE_BYTES },
        );
      }
    }
    if (key === 'limit' && !/^\d{1,5}$/.test(value)) {
      throw cliError(OBSIDIAN_CLI_ERROR.ARG_INVALID, 'limit 必须是 1-99999 的整数', { command });
    }
    if (key === 'format' && !['json', 'tsv', 'csv', 'text', 'md', 'yaml'].includes(value)) {
      throw cliError(OBSIDIAN_CLI_ERROR.ARG_INVALID, `不支持的 format：${value}`, { command });
    }
    argv.push(`${key}=${value}`);
  }

  for (const required of spec.required) {
    if (!(required in args)) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.ARG_REQUIRED,
        `命令 ${command} 缺少必填参数：${required}`,
        { command, arg: required },
      );
    }
  }

  // 正文写入：自动追加 raw，防止 CLI 把内容里的反斜杠当 \n / \t 转义解释。
  // 这是保真写入的前提，不是可选优化。
  const effectiveFlags = ('content' in args) && (spec.flags ?? []).includes('raw')
    ? [...new Set([...flags, 'raw'])]
    : flags;

  for (const flag of effectiveFlags) {
    if (FORBIDDEN_FLAGS.has(flag)) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.COMMAND_FORBIDDEN,
        `开关被禁止：${flag}（不允许依赖活动文件或覆盖写入）`,
        { command, flag },
      );
    }
    if (!allowedFlags.has(flag)) {
      throw cliError(OBSIDIAN_CLI_ERROR.ARG_NOT_ALLOWED, `命令 ${command} 不接受开关：${flag}`, { command, flag });
    }
    argv.push(flag);
  }

  for (const flag of internals) {
    if (!(spec.internalFlags ?? []).includes(flag)) {
      throw cliError(OBSIDIAN_CLI_ERROR.ARG_NOT_ALLOWED, `命令 ${command} 不接受内部开关：${flag}`, { command });
    }
    if (allowInternal !== true) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.COMMAND_FORBIDDEN,
        `内部开关 ${flag} 不允许经由普通调用使用`,
        { command, flag },
      );
    }
    argv.push(flag);
  }

  if (spec.positional) {
    if (positional !== null) {
      if (typeof positional !== 'string' || !/^[a-z][a-z0-9:-]*$/.test(positional)) {
        throw cliError(OBSIDIAN_CLI_ERROR.ARG_INVALID, '位置参数必须是命令名', { command });
      }
      argv.push(positional);
    }
  }

  return { argv, spec };
}

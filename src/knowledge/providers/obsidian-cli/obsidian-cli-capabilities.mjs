// Obsidian CLI 能力探测（POC-10）。
//
// 关键原则：能力来自**实际 help 输出**，不来自硬编码版本号。
// 版本号只用于记录，不用来推断「这个命令应该有」。
//
// 探测内容：
//   - CLI 是否可用（能否启动、退出码）
//   - 版本（obsidian version）
//   - 命令清单（obsidian help）
//   - 每个登记命令是否存在
//   - Vault 列表是否可读（obsidian vaults）
//
// 任何一项探测失败都如实记录，不猜。

import { cliError, OBSIDIAN_CLI_ERROR } from './obsidian-cli-errors.mjs';
import { REQUIRED_COMMANDS, FORBIDDEN_COMMANDS } from './obsidian-cli-command-policy.mjs';

/** 能力状态。 */
export const CLI_CAPABILITY_STATE = Object.freeze({
  READY: 'ready',
  NO_CLI: 'obsidian_cli_unavailable',
  INCOMPATIBLE: 'obsidian_cli_incompatible',
  APP_NOT_READY: 'obsidian_app_unavailable',
});

/**
 * 解析 `obsidian help` 的命令清单。
 *
 * 实测格式（1.16.2）：
 *   `  read                  Read file contents`
 *   `    path=<path>         - File path`
 */
export function parseHelpCommands(helpText) {
  const commands = new Map();
  let current = null;
  for (const rawLine of String(helpText ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const cmdMatch = rawLine.match(/^ {2}([a-z][a-z0-9:-]*)\s{2,}(.+)$/);
    if (cmdMatch) {
      current = { command: cmdMatch[1], description: cmdMatch[2].trim(), args: [], flags: [] };
      commands.set(current.command, current);
      continue;
    }
    const argMatch = rawLine.match(/^ {4}([A-Za-z][A-Za-z0-9:-]*)(=(\S+))?\s{2,}-\s(.+)$/);
    if (argMatch && current) {
      if (argMatch[2]) {
        current.args.push({ name: argMatch[1], acceptsValue: true });
      } else {
        current.flags.push({ name: argMatch[1] });
      }
    }
  }
  return commands;
}

/** 解析版本输出：`1.16.2 (installer 1.15.1)`。 */
export function parseVersionOutput(stdout) {
  const text = String(stdout ?? '').trim();
  const m = text.match(/^(\d+)\.(\d+)\.(\d+)/);
  const installer = text.match(/installer\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!m) return { cliVersion: null, installerVersion: null, raw: text };
  return {
    cliVersion: `${m[1]}.${m[2]}.${m[3]}`,
    installerVersion: installer ? `${installer[1]}.${installer[2]}.${installer[3]}` : null,
    raw: text,
  };
}

/**
 * 探测 CLI 能力。
 *
 * @param {object} deps
 * @param {object} deps.runner CLI Runner
 */
export function createCapabilityProbe({ runner }) {
  let cache = null;

  /** 强制重新探测（带短时缓存）。 */
  async function probe({ cacheTtlMs = 5 * 60 * 1000 } = {}) {
    if (cache && Date.now() - cache.probedAtMs < cacheTtlMs) return cache;

    const probedAt = new Date().toISOString();
    const probedAtMs = Date.now();

    // 1) 版本
    let version;
    try {
      const out = await runner.run(['version']);
      version = { ok: true, ...parseVersionOutput(out.stdout) };
    } catch (error) {
      version = {
        ok: false, errorCode: error?.code ?? null, message: String(error?.message ?? error),
      };
    }

    // 2) help（命令清单）
    let help;
    try {
      const out = await runner.run(['help']);
      const commands = parseHelpCommands(out.stdout);
      help = { ok: true, commandCount: commands.size, commands };
    } catch (error) {
      help = {
        ok: false, errorCode: error?.code ?? null,
        message: String(error?.message ?? error), commands: new Map(),
      };
    }

    // 3) Vault 列表可读性
    let vaults;
    try {
      const out = await runner.run(['vaults']);
      const lines = String(out.stdout).replace(/\r\n/g, '\n').split('\n')
        .filter((l) => l.trim() !== '');
      vaults = { ok: true, count: lines.length };
    } catch (error) {
      vaults = {
        ok: false, errorCode: error?.code ?? null, message: String(error?.message ?? error),
      };
    }

    // 4) 逐命令判定
    const commandSupport = {};
    for (const command of REQUIRED_COMMANDS) {
      commandSupport[command] = help.ok && help.commands.has(command);
    }
    const missingRequired = REQUIRED_COMMANDS.filter((c) => commandSupport[c] !== true);
    const forbiddenPresent = [...FORBIDDEN_COMMANDS].filter((c) => help.ok && help.commands.has(c));

    let state;
    if (!version.ok && !help.ok) state = CLI_CAPABILITY_STATE.NO_CLI;
    else if (!help.ok) state = CLI_CAPABILITY_STATE.INCOMPATIBLE;
    else if (missingRequired.length > 0) state = CLI_CAPABILITY_STATE.INCOMPATIBLE;
    else if (!vaults.ok) state = CLI_CAPABILITY_STATE.APP_NOT_READY;
    else state = CLI_CAPABILITY_STATE.READY;

    cache = {
      probedAt,
      probedAtMs,
      state,
      version,
      helpOk: help.ok,
      commandCount: help.commandCount ?? 0,
      vaultsReadable: vaults.ok,
      vaultCount: vaults.ok ? vaults.count : null,
      commandSupport,
      missingRequired,
      // 记录「CLI 确实存在这些危险命令」——本系统仍然禁止它们（双重事实，不是许可）
      forbiddenCommandsPresent: forbiddenPresent,
      commands: help.commands,
    };
    return cache;
  }

  /** 断言 CLI 就绪，否则抛稳定错误码。 */
  async function assertReady({ cacheTtlMs } = {}) {
    const caps = await probe({ cacheTtlMs });
    if (caps.state === CLI_CAPABILITY_STATE.READY) return caps;
    if (caps.state === CLI_CAPABILITY_STATE.NO_CLI) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.CLI_UNAVAILABLE,
        'Obsidian 官方 CLI 不可用（未找到命令或无法启动）',
        { state: caps.state },
      );
    }
    if (caps.state === CLI_CAPABILITY_STATE.APP_NOT_READY) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.APP_UNAVAILABLE,
        'Obsidian 桌面应用未就绪：CLI 存在但无法读取 Vault 列表',
        { state: caps.state },
      );
    }
    throw cliError(
      OBSIDIAN_CLI_ERROR.CLI_INCOMPATIBLE,
      `Obsidian CLI 缺少必需命令：${caps.missingRequired.join(', ')}`,
      { state: caps.state, missingRequired: caps.missingRequired },
    );
  }

  /** 清除缓存（测试用）。 */
  function reset() { cache = null; }

  return Object.freeze({ probe, assertReady, reset });
}

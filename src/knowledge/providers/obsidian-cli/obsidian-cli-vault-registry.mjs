// Obsidian Vault 目录（POC-10）。
//
// 职责：把 `obsidian vaults verbose` 的结果变成「可精确匹配的 Vault 列表」。
//
// 硬约束：
// 1. 只按**精确名称**匹配，不做模糊匹配、不猜主 Vault。
// 2. 名称重复 → 拒绝（无法唯一确定目标）。
// 3. 宿主机绝对路径**不落盘、不出 API、不进日志**，只用于本机一次性核验。
// 4. 不扫描磁盘寻找 Vault —— 只认 CLI 已经知道的那些。

import { cliError, OBSIDIAN_CLI_ERROR } from './obsidian-cli-errors.mjs';
import { parseVaultsVerbose } from './obsidian-cli-output-parser.mjs';
import { validateVaultName } from './obsidian-cli-command-policy.mjs';

export const DEFAULT_VAULT_CACHE_TTL_MS = 60 * 1000;

/**
 * 创建 Vault 目录读取器。
 *
 * @param {object} deps
 * @param {object} deps.runner CLI Runner
 * @param {function} [deps.now]
 */
export function createObsidianVaultCatalog({ runner, now = () => Date.now() }) {
  let cache = null;

  /**
   * 列出 CLI 已知的 Vault。
   *
   * 返回值只含名称与「本机是否提供了路径」的布尔值，不含路径本体。
   */
  async function listVaults({ force = false, cacheTtlMs = DEFAULT_VAULT_CACHE_TTL_MS } = {}) {
    if (!force && cache !== null && now() - cache.atMs < cacheTtlMs) {
      return cache.vaults;
    }
    const out = await runner.run(['vaults', 'verbose']);
    const parsed = parseVaultsVerbose(out.stdout);
    const vaults = parsed
      .filter((v) => v.name !== '')
      .map((v) => ({ name: v.name, hostPathKnown: v.hostPath !== null && v.hostPath !== '' }));
    cache = { atMs: now(), vaults };
    return vaults;
  }

  /**
   * 精确解析一个 Vault 名称。
   *
   * @returns {Promise<{name: string, hostPathKnown: boolean}>}
   */
  async function resolveVault({ vaultName, force = false } = {}) {
    validateVaultName(vaultName);
    const vaults = await listVaults({ force });
    const matches = vaults.filter((v) => v.name === vaultName);
    if (matches.length === 0) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.VAULT_UNKNOWN,
        `CLI 未识别该 Vault：${vaultName}`,
        { vaultName, knownCount: vaults.length },
      );
    }
    if (matches.length > 1) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.VAULT_AMBIGUOUS,
        `存在多个同名 Vault：${vaultName}（无法唯一确定目标，拒绝执行）`,
        { vaultName, matchCount: matches.length },
      );
    }
    return matches[0];
  }

  /** 清除缓存（测试用 / 注册变更后强制刷新）。 */
  function reset() { cache = null; }

  return Object.freeze({ listVaults, resolveVault, reset });
}

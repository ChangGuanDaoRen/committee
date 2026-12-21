// Security Posture 汇总（POC-07）。
//
// 把所有检查项汇总成一个可审计的状态报告。
// 不显示密钥、不显示完整绝对路径、不允许 UI 跳过检查。

import {
  checkAuthentication, checkRuntime, checkKnowledge,
  checkGovernance, checkMigration, checkServer, checkBackup,
} from './security-checks.mjs';
import { computeReadiness, blockingReasons } from './security-readiness.mjs';

/**
 * 生成 Security Posture。
 *
 * @param {object} input
 * @param {object} input.mode
 * @param {object} [input.authenticator]
 * @param {boolean} [input.rootEnrolled]
 * @param {object} [input.sandboxEnv]
 * @param {Array} [input.adapterList]
 * @param {object} [input.contentStats]
 * @param {object} [input.keyProviderInfo]
 * @param {boolean} [input.backupEncrypted]
 * @param {Array} [input.ruleSets]
 * @param {boolean} [input.importExecutorLocked]
 * @param {number} [input.pendingManifests]
 * @param {string} [input.bindHost]
 * @param {boolean} [input.tlsEnabled]
 * @param {boolean} [input.apiBoundaryClean]
 * @param {boolean} [input.unifiedBackupAvailable]
 * @param {string} [input.lastBackupAt]
 */
export function buildSecurityPosture(input = {}) {
  const checks = [
    ...checkAuthentication({
      authenticator: input.authenticator,
      rootEnrolled: input.rootEnrolled === true,
      passkeyProviderAvailable: input.passkeyProviderAvailable === true,
    }),
    ...checkRuntime({
      sandboxEnv: input.sandboxEnv,
      adapterList: input.adapterList ?? [],
    }),
    ...checkKnowledge({
      contentStats: input.contentStats ?? null,
      keyProviderInfo: input.keyProviderInfo ?? null,
      backupEncrypted: input.backupEncrypted === true,
    }),
    ...checkGovernance({ ruleSets: input.ruleSets ?? [] }),
    ...checkMigration({
      importExecutorLocked: input.importExecutorLocked !== false,
      pendingManifests: input.pendingManifests ?? 0,
    }),
    ...checkServer({
      mode: input.mode,
      tlsEnabled: input.tlsEnabled === true,
      bindHost: input.bindHost ?? '127.0.0.1',
      apiBoundaryClean: input.apiBoundaryClean !== false,
    }),
    ...checkBackup({
      unifiedBackupAvailable: input.unifiedBackupAvailable === true,
      lastBackupAt: input.lastBackupAt ?? null,
    }),
  ];

  const readiness = computeReadiness(checks);

  // 按分类汇总
  const byCategory = {};
  for (const c of checks) {
    if (!byCategory[c.category]) byCategory[c.category] = { ok: 0, warn: 0, fail: 0, locked: 0, not_applicable: 0 };
    byCategory[c.category][c.status] = (byCategory[c.category][c.status] ?? 0) + 1;
  }

  return {
    generatedAt: new Date().toISOString(),
    mode: input.mode ?? null,
    readiness: readiness.level,
    readinessReasons: readiness.reasons,
    blockingReasons: blockingReasons(checks),
    summary: byCategory,
    checks,
    // 明确声明：不因测试通过而声称生产就绪
    disclaimer: '本报告基于运行时探测。production_ready 需要用户完成 Root 初始化、'
      + '批准正式治理制度、验证数据保护与恢复。',
  };
}

// Security Posture 动态探测（POC-08）。
//
// POC-07 缺陷：security-status.mjs 里大量硬编码输入（rootEnrolled: false、
// passkeyProviderAvailable: false、apiBoundaryClean: true …），
// 报告看起来像检测，实际是常量。
//
// 本模块从真实运行环境采集每一项，并为每项附 evidence 与 checkedAt。
//
// 状态语义（严格）：
//   ok            —— 已实测成立
//   warn          —— 成立但有保留
//   fail          —— 实测不成立
//   locked        —— 设计上未启用（需用户操作/批准）
//   not_applicable—— 不适用于当前配置
//   not_verified  —— 无法验证（环境缺失、探测失败）
//
// **not_verified 绝不等于 ok。**

import fs from 'node:fs';
import path from 'node:path';
import { inspectSandboxEnvironment } from '../../runtime/sandbox/sandbox-inspector.mjs';

/** 状态常量。 */
export const POSTURE_STATUS = Object.freeze({
  OK: 'ok',
  WARN: 'warn',
  FAIL: 'fail',
  LOCKED: 'locked',
  NOT_APPLICABLE: 'not_applicable',
  NOT_VERIFIED: 'not_verified',
});

/** 分类。 */
export const POSTURE_CATEGORY = Object.freeze({
  IDENTITY: 'identity',
  EXECUTION: 'execution',
  DATA: 'data',
  BACKUP: 'backup',
  GOVERNANCE: 'governance',
  MIGRATION: 'migration',
  SERVER: 'server',
});

/** Readiness 等级。 */
export const POSTURE_READINESS = Object.freeze({
  LOCKED: 'locked',
  DEVELOPMENT_ONLY: 'development_only',
  PARTIALLY_HARDENED: 'partially_hardened',
  SECURITY_READY_FOR_REVIEW: 'security_ready_for_review',
  PRODUCTION_READY: 'production_ready',
});

function item({
  id, category, status, blocking = false, evidence, reason = null, checkedAt,
}) {
  return {
    id, category, status, blocking,
    evidence: evidence ?? null,
    reason: reason ?? null,
    checkedAt,
  };
}

/**
 * 动态采集 Security Posture。
 *
 * 每一项都来自真实探测；缺数据时记 not_verified 而不是 ok。
 *
 * @param {object} input 真实运行时对象（可为 null，表示未配置）
 */
export async function collectSecurityPosture(input = {}) {
  const checkedAt = new Date().toISOString();
  const checks = [];

  // =========================================================================
  // 身份
  // =========================================================================

  // Root Enrollment
  {
    const authStore = input.authStore ?? null;
    if (!authStore) {
      checks.push(item({
        id: 'identity.root_enrollment', category: POSTURE_CATEGORY.IDENTITY,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { authStore: 'absent' },
        reason: 'ROOT NOT ENROLLED：未配置 Auth Store',
      }));
    } else {
      const state = authStore.getRootEnrollmentState();
      if (state.status === 'enrolled') {
        checks.push(item({
          id: 'identity.root_enrollment', category: POSTURE_CATEGORY.IDENTITY,
          status: POSTURE_STATUS.OK, checkedAt,
          evidence: { enrolledAt: state.enrolledAt, principalId: state.enrolledPrincipalId },
        }));
      } else {
        checks.push(item({
          id: 'identity.root_enrollment', category: POSTURE_CATEGORY.IDENTITY,
          status: POSTURE_STATUS.LOCKED, blocking: true, checkedAt,
          evidence: { status: state.status, enrollmentClosed: state.enrollmentClosed },
          reason: 'ROOT NOT ENROLLED：需要用户亲自完成 Passkey Enrollment',
        }));
      }
    }
  }

  // Passkey Provider
  {
    const svc = input.webAuthnService ?? null;
    if (!svc) {
      checks.push(item({
        id: 'identity.passkey_provider', category: POSTURE_CATEGORY.IDENTITY,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { webAuthnService: 'absent' },
        reason: '未配置 WebAuthn 服务',
      }));
    } else {
      const status = svc.getRootStatus();
      checks.push(item({
        id: 'identity.passkey_provider', category: POSTURE_CATEGORY.IDENTITY,
        status: POSTURE_STATUS.OK, checkedAt,
        evidence: {
          rpId: svc.rpId,
          origins: svc.origins,
          credentialCount: status.credentialCount,
          policyVersion: status.policyVersion,
          requireUserVerification: svc.requireUserVerification,
        },
      }));
    }
  }

  // 会话存储
  {
    const authStore = input.authStore ?? null;
    if (!authStore) {
      checks.push(item({
        id: 'identity.session_store', category: POSTURE_CATEGORY.IDENTITY,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { authStore: 'absent' },
      }));
    } else {
      const integrity = authStore.checkIntegrity();
      checks.push(item({
        id: 'identity.session_store', category: POSTURE_CATEGORY.IDENTITY,
        status: integrity.ok ? POSTURE_STATUS.OK : POSTURE_STATUS.FAIL,
        blocking: !integrity.ok, checkedAt,
        evidence: {
          activeSessions: integrity.activeSessionCount,
          activeCredentials: integrity.activeCredentialCount,
          auditEvents: integrity.auditCount,
        },
      }));
    }
  }

  // =========================================================================
  // 执行隔离
  // =========================================================================

  {
    const sandboxEnv = input.sandboxEnv ?? await inspectSandboxEnvironment();
    if (sandboxEnv.osIsolationAvailable) {
      checks.push(item({
        id: 'execution.docker_isolation', category: POSTURE_CATEGORY.EXECUTION,
        status: POSTURE_STATUS.OK, checkedAt,
        evidence: {
          dockerVersion: sandboxEnv.dockerEngineVersion,
          isolation: sandboxEnv.dockerIsolation,
        },
      }));
    } else if (!sandboxEnv.dockerAvailable) {
      checks.push(item({
        id: 'execution.docker_isolation', category: POSTURE_CATEGORY.EXECUTION,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: {
          dockerAvailable: false,
          errorKind: sandboxEnv.dockerErrorKind,
          verdict: sandboxEnv.verdict,
        },
        reason: 'DOCKER_INTEGRATION_NOT_RUN：本机无 Docker Engine，无法验证 OS 级隔离；'
          + '生产 Runtime 必须 fail-closed',
      }));
    } else {
      checks.push(item({
        id: 'execution.docker_isolation', category: POSTURE_CATEGORY.EXECUTION,
        status: POSTURE_STATUS.FAIL, blocking: true, checkedAt,
        evidence: { verdict: sandboxEnv.verdict, isolation: sandboxEnv.dockerIsolation },
        reason: 'Docker 可用但隔离验证未通过',
      }));
    }
  }

  // Runtime Adapter
  {
    const adapters = input.adapterList ?? null;
    if (adapters === null) {
      checks.push(item({
        id: 'execution.runtime_adapters', category: POSTURE_CATEGORY.EXECUTION,
        status: POSTURE_STATUS.NOT_VERIFIED, checkedAt,
        evidence: { adapterList: 'not provided' },
      }));
    } else {
      const testOnly = adapters.filter((a) => a.testOnly);
      checks.push(item({
        id: 'execution.runtime_adapters', category: POSTURE_CATEGORY.EXECUTION,
        status: adapters.length === 0
          ? POSTURE_STATUS.LOCKED
          : (testOnly.length === adapters.length ? POSTURE_STATUS.WARN : POSTURE_STATUS.OK),
        blocking: adapters.length === 0 || testOnly.length > 0, checkedAt,
        evidence: { total: adapters.length, testOnly: testOnly.map((a) => a.adapterId) },
        reason: adapters.length === 0 ? '未注册任何 Adapter' : null,
      }));
    }
  }

  // =========================================================================
  // 数据保护
  // =========================================================================

  // Key Provider
  {
    const kp = input.keyProvider ?? null;
    if (!kp) {
      checks.push(item({
        id: 'data.key_provider', category: POSTURE_CATEGORY.DATA,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { keyProvider: 'absent' },
      }));
    } else {
      const caps = typeof kp.describeCapabilities === 'function'
        ? kp.describeCapabilities() : {};
      const locked = caps.locked === true;
      const testOnly = caps.testOnly === true || kp.testOnly === true;
      const persistent = caps.persistent === true || kp.persistent === true;
      const unavailable = kp.unavailable ?? { available: true };

      if (locked || unavailable.available === false) {
        checks.push(item({
          id: 'data.key_provider', category: POSTURE_CATEGORY.DATA,
          status: POSTURE_STATUS.LOCKED, blocking: true, checkedAt,
          evidence: { providerId: caps.providerId, locked, unavailable },
          reason: `Key Provider 不可用：${unavailable.reason ?? caps.reason ?? '已锁定'}`,
        }));
      } else if (testOnly) {
        checks.push(item({
          id: 'data.key_provider', category: POSTURE_CATEGORY.DATA,
          status: POSTURE_STATUS.WARN, blocking: true, checkedAt,
          evidence: { providerId: caps.providerId, testOnly, persistent },
          reason: 'Key Provider 为测试实现（内存密钥，重启丢失）',
        }));
      } else {
        checks.push(item({
          id: 'data.key_provider', category: POSTURE_CATEGORY.DATA,
          status: POSTURE_STATUS.OK, checkedAt,
          evidence: {
            providerId: caps.providerId,
            systemProtected: caps.systemProtected,
            persistent,
            loadProblems: caps.loadProblems ?? 0,
          },
        }));
      }
    }
  }

  // KEK 持久化
  {
    const kp = input.keyProvider ?? null;
    if (!kp || typeof kp.listKeys !== 'function') {
      checks.push(item({
        id: 'data.kek_persistence', category: POSTURE_CATEGORY.DATA,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { keyProvider: 'absent or not persistent' },
      }));
    } else {
      const keys = await kp.listKeys();
      const current = keys.find((k) => k.isCurrent) ?? null;
      const caps = typeof kp.describeCapabilities === 'function'
        ? kp.describeCapabilities() : {};
      const persistent = caps.persistent === true || kp.persistent === true;
      checks.push(item({
        id: 'data.kek_persistence', category: POSTURE_CATEGORY.DATA,
        status: persistent && current !== null ? POSTURE_STATUS.OK : POSTURE_STATUS.WARN,
        blocking: !persistent, checkedAt,
        evidence: {
          keyCount: keys.length,
          currentKeyId: current ? current.keyId.slice(0, 24) : null,
          persistent,
        },
        reason: persistent ? null : 'KEK 未持久化：进程重启后无法解密已有数据',
      }));
    }
  }

  // Blob 加密
  {
    const stats = input.contentStats ?? null;
    if (stats === null) {
      checks.push(item({
        id: 'data.blob_encryption', category: POSTURE_CATEGORY.DATA,
        status: POSTURE_STATUS.NOT_APPLICABLE, checkedAt,
        evidence: { contentStats: 'not provided' },
      }));
    } else if (stats.contentCount === 0) {
      checks.push(item({
        id: 'data.blob_encryption', category: POSTURE_CATEGORY.DATA,
        status: POSTURE_STATUS.NOT_APPLICABLE, checkedAt,
        evidence: { contentCount: 0 },
      }));
    } else {
      const allEncrypted = stats.plaintextCount === 0;
      checks.push(item({
        id: 'data.blob_encryption', category: POSTURE_CATEGORY.DATA,
        status: allEncrypted ? POSTURE_STATUS.OK : POSTURE_STATUS.WARN,
        blocking: !allEncrypted, checkedAt,
        evidence: {
          encrypted: stats.encryptedCount,
          plaintext: stats.plaintextCount,
          total: stats.contentCount,
        },
        reason: allEncrypted ? null : `${stats.plaintextCount} 个内容仍为明文`,
      }));
    }
  }

  // SQLite 加密（如实：未实现）
  {
    const sqliteEncryption = input.sqliteEncryption ?? null;
    if (sqliteEncryption === null) {
      checks.push(item({
        id: 'data.sqlite_encryption', category: POSTURE_CATEGORY.DATA,
        status: POSTURE_STATUS.WARN, blocking: true, checkedAt,
        evidence: { implemented: false, scheme: null },
        reason: 'SQLite 数据库本身未加密（只有 Blob 加密）；元数据为明文。'
          + 'SQLCipher 可行性评估结论见 docs/security/poc-08-sqlite-encryption-assessment.md',
      }));
    } else {
      checks.push(item({
        id: 'data.sqlite_encryption', category: POSTURE_CATEGORY.DATA,
        status: sqliteEncryption.verified ? POSTURE_STATUS.OK : POSTURE_STATUS.WARN,
        blocking: !sqliteEncryption.verified, checkedAt,
        evidence: sqliteEncryption,
        reason: sqliteEncryption.verified ? null : sqliteEncryption.reason ?? '未验证',
      }));
    }
  }

  // =========================================================================
  // 备份
  // =========================================================================

  {
    const backup = input.backupInfo ?? null;
    if (!backup) {
      checks.push(item({
        id: 'backup.unified', category: POSTURE_CATEGORY.BACKUP,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { backupManager: 'absent' },
        reason: '未配置统一备份管理器',
      }));
    } else {
      checks.push(item({
        id: 'backup.unified', category: POSTURE_CATEGORY.BACKUP,
        status: POSTURE_STATUS.OK, checkedAt,
        evidence: {
          storeCount: backup.storeCount ?? null,
          encrypted: backup.encrypted ?? null,
          signed: backup.signed ?? null,
        },
      }));
    }
  }

  {
    const drill = input.restoreDrill ?? null;
    if (!drill) {
      checks.push(item({
        id: 'backup.restore_drill', category: POSTURE_CATEGORY.BACKUP,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { restoreDrill: 'never run' },
        reason: '尚未执行恢复演练',
      }));
    } else {
      checks.push(item({
        id: 'backup.restore_drill', category: POSTURE_CATEGORY.BACKUP,
        status: drill.passed ? POSTURE_STATUS.OK : POSTURE_STATUS.FAIL,
        blocking: !drill.passed, checkedAt,
        evidence: drill,
        reason: drill.passed ? null : drill.failureReason ?? '恢复演练失败',
      }));
    }
  }

  // =========================================================================
  // 治理
  // =========================================================================

  {
    const gov = input.governanceInfo ?? null;
    if (!gov) {
      checks.push(item({
        id: 'governance.active_rules', category: POSTURE_CATEGORY.GOVERNANCE,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { governance: 'absent' },
      }));
    } else {
      const activeCount = gov.activeRuleCount ?? 0;
      checks.push(item({
        id: 'governance.active_rules', category: POSTURE_CATEGORY.GOVERNANCE,
        status: activeCount > 0 ? POSTURE_STATUS.OK : POSTURE_STATUS.LOCKED,
        blocking: activeCount === 0, checkedAt,
        evidence: { activeRuleCount: activeCount, candidateCount: gov.candidateRuleCount ?? 0 },
        reason: activeCount === 0
          ? 'NO FORMAL GOVERNANCE RULE ACTIVATED：正式治理规则未激活（需用户批准制度参数）'
          : null,
      }));
    }
  }

  // =========================================================================
  // 迁移
  // =========================================================================

  {
    const mig = input.migrationInfo ?? null;
    if (!mig) {
      checks.push(item({
        id: 'migration.executor', category: POSTURE_CATEGORY.MIGRATION,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { migration: 'absent' },
      }));
    } else {
      checks.push(item({
        id: 'migration.executor', category: POSTURE_CATEGORY.MIGRATION,
        status: mig.productionLocked ? POSTURE_STATUS.LOCKED : POSTURE_STATUS.FAIL,
        blocking: mig.productionLocked === true, checkedAt,
        evidence: {
          productionLocked: mig.productionLocked,
          pendingManifests: mig.pendingManifests ?? 0,
          approvedManifests: mig.approvedManifests ?? 0,
        },
        reason: mig.productionLocked
          ? 'PRODUCTION IMPORT LOCKED：真实数据导入未实现'
          : 'Production Import 未锁定（不应发生）',
      }));
    }
  }

  // =========================================================================
  // Server
  // =========================================================================

  {
    const server = input.serverInfo ?? null;
    if (!server) {
      checks.push(item({
        id: 'server.binding', category: POSTURE_CATEGORY.SERVER,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { server: 'absent' },
      }));
    } else {
      const loopback = ['127.0.0.1', 'localhost', '::1'].includes(server.host);
      checks.push(item({
        id: 'server.binding', category: POSTURE_CATEGORY.SERVER,
        status: loopback ? POSTURE_STATUS.OK : POSTURE_STATUS.FAIL,
        blocking: !loopback, checkedAt,
        evidence: { host: server.host, port: server.port },
        reason: loopback ? null : `绑定到非 loopback：${server.host}`,
      }));
      checks.push(item({
        id: 'server.tls', category: POSTURE_CATEGORY.SERVER,
        status: server.tlsEnabled ? POSTURE_STATUS.OK : POSTURE_STATUS.WARN,
        blocking: !server.tlsEnabled, checkedAt,
        evidence: { tlsEnabled: server.tlsEnabled },
        reason: server.tlsEnabled ? null : '无 TLS（仅 loopback 明文 HTTP）',
      }));
    }
  }

  {
    const boundary = input.apiBoundary ?? null;
    if (boundary === null) {
      checks.push(item({
        id: 'server.api_boundary', category: POSTURE_CATEGORY.SERVER,
        status: POSTURE_STATUS.NOT_VERIFIED, blocking: true, checkedAt,
        evidence: { apiBoundary: 'not scanned' },
      }));
    } else {
      checks.push(item({
        id: 'server.api_boundary', category: POSTURE_CATEGORY.SERVER,
        status: boundary.clean ? POSTURE_STATUS.OK : POSTURE_STATUS.FAIL,
        blocking: !boundary.clean, checkedAt,
        evidence: boundary,
        reason: boundary.clean ? null : 'Server 仍访问内部对象',
      }));
    }
  }

  // =========================================================================
  // 汇总
  // =========================================================================

  const readiness = computeReadinessFromChecks(checks);
  return {
    generatedAt: checkedAt,
    checks,
    readiness,
    blockingIssues: checks.filter((c) => c.blocking && c.status !== POSTURE_STATUS.OK),
    summary: summarize(checks),
  };
}

/** 按状态汇总。 */
export function summarize(checks) {
  const out = {};
  for (const c of checks) {
    if (!out[c.category]) {
      out[c.category] = {
        ok: 0, warn: 0, fail: 0, locked: 0, not_applicable: 0, not_verified: 0, total: 0,
      };
    }
    out[c.category][c.status] = (out[c.category][c.status] ?? 0) + 1;
    out[c.category].total += 1;
  }
  return out;
}

/**
 * 从检查项计算 readiness。
 *
 * 严格规则：
 *   - 任一 blocking fail            → partially_hardened
 *   - 任一 blocking not_verified    → 最多 security_ready_for_review
 *   - 任一 blocking locked          → 最多 security_ready_for_review
 *   - 任一 blocking warn            → partially_hardened
 *   - 全部 ok/not_applicable        → production_ready
 *
 * 注意：not_verified 与 locked 都阻止 production_ready，
 * 因为「没验证过」和「设计上未启用」都不等于「已验证安全」。
 */
export function computeReadinessFromChecks(checks) {
  const blocking = checks.filter((c) => c.blocking);
  const fails = blocking.filter((c) => c.status === POSTURE_STATUS.FAIL);
  // not_verified 一律参与判定（不看 blocking 标记）：
  // 否则可以把未验证项标成非阻塞来骗过 readiness。
  const unverified = checks.filter((c) => c.status === POSTURE_STATUS.NOT_VERIFIED);
  const lockeds = blocking.filter((c) => c.status === POSTURE_STATUS.LOCKED);
  const warns = blocking.filter((c) => c.status === POSTURE_STATUS.WARN);
  const allGood = checks.every(
    (c) => c.status === POSTURE_STATUS.OK || c.status === POSTURE_STATUS.NOT_APPLICABLE,
  );

  const reasons = [];
  const blockingIds = [];

  if (fails.length > 0) {
    reasons.push(`${fails.length} 项实测失败`);
    blockingIds.push(...fails.map((c) => c.id));
    return {
      level: POSTURE_READINESS.PARTIALLY_HARDENED,
      reasons, blockingIds, counts: countsOf(checks),
    };
  }
  if (unverified.length > 0) {
    reasons.push(`${unverified.length} 项无法验证`);
    blockingIds.push(...unverified.map((c) => c.id));
    if (lockeds.length > 0) {
      reasons.push(`${lockeds.length} 项设计上未启用`);
      blockingIds.push(...lockeds.map((c) => c.id));
    }
    return {
      level: POSTURE_READINESS.SECURITY_READY_FOR_REVIEW,
      reasons, blockingIds, counts: countsOf(checks),
    };
  }
  if (lockeds.length > 0) {
    reasons.push(`${lockeds.length} 项设计上未启用（需用户操作或批准）`);
    blockingIds.push(...lockeds.map((c) => c.id));
    return {
      level: POSTURE_READINESS.SECURITY_READY_FOR_REVIEW,
      reasons, blockingIds, counts: countsOf(checks),
    };
  }
  if (warns.length > 0) {
    reasons.push(`${warns.length} 项警告`);
    blockingIds.push(...warns.map((c) => c.id));
    return {
      level: POSTURE_READINESS.PARTIALLY_HARDENED,
      reasons, blockingIds, counts: countsOf(checks),
    };
  }
  if (allGood) {
    reasons.push('全部检查通过');
    return {
      level: POSTURE_READINESS.PRODUCTION_READY,
      reasons, blockingIds, counts: countsOf(checks),
    };
  }
  reasons.push('存在未归类状态');
  return {
    level: POSTURE_READINESS.DEVELOPMENT_ONLY,
    reasons, blockingIds, counts: countsOf(checks),
  };
}

function countsOf(checks) {
  const c = { ok: 0, warn: 0, fail: 0, locked: 0, not_applicable: 0, not_verified: 0 };
  for (const chk of checks) c[chk.status] = (c[chk.status] ?? 0) + 1;
  return c;
}

/**
 * 静态扫描 API 边界（真实读源码，不靠传参）。
 */
export function scanApiBoundary({ srcDir } = {}) {
  const apiDir = path.join(srcDir ?? path.join(process.cwd(), 'src'), 'server', 'api');
  const result = { clean: true, scannedFiles: [], violations: [] };
  if (!fs.existsSync(apiDir)) {
    return { clean: false, scannedFiles: [], violations: [], reason: 'api 目录不存在' };
  }
  for (const entry of fs.readdirSync(apiDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
    const full = path.join(apiDir, entry.name);
    result.scannedFiles.push(entry.name);
    const text = fs.readFileSync(full, 'utf8');
    // 逐行检查，跳过注释行
    text.split(/\r?\n/).forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      if (line.includes('__internal')) {
        result.violations.push({ file: entry.name, line: idx + 1, text: trimmed.slice(0, 120) });
      }
    });
  }
  result.clean = result.violations.length === 0;
  return result;
}

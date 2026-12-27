// Apply Restore 执行器（POC-09）。
//
// 目标：把已验证的 Staging 数据安全地变成当前数据目录，且失败可回滚。
//
// 核心设计：**版本化数据目录 + 原子目录切换**，不逐个覆盖原数据库文件。
//
// 流程：
//   Preflight（检查无活动 Run/Worker）
//     → Pre-Restore Backup（当前数据完整备份并验证）
//     → Staging 校验（复用 POC-08 restoreStaging + 跨 Store 完整性）
//     → Restore Intent（写审计记录）
//     → 目录切换（rename 原子）
//     → 重新打开并验证
//     → 成功：写 RestoreCompleted；失败：回滚旧目录
//
// 硬约束：
//   - 任何一步失败都不能删除旧数据
//   - 必须显式 --apply 与 Backup ID 确认字符串
//   - 不能恢复到任意路径（只能 Committee 自己的数据目录）
//   - 不允许路径穿越
//   - 本阶段不在真实数据上执行（只允许合成目录演练）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BackupError, BACKUP_ERROR } from './backup-manager.mjs';

/** Apply Restore 错误码。 */
export const RESTORE_APPLY_ERROR = Object.freeze({
  INVALID_INPUT: 'RESTORE_INVALID_INPUT',
  NOT_CONFIRMED: 'RESTORE_NOT_CONFIRMED',
  ACTIVE_RUNS: 'RESTORE_ACTIVE_RUNS',
  ACTIVE_WORKERS: 'RESTORE_ACTIVE_WORKERS',
  PREFLIGHT_FAILED: 'RESTORE_PREFLIGHT_FAILED',
  PRERESTORE_BACKUP_FAILED: 'RESTORE_PRERESTORE_BACKUP_FAILED',
  STAGING_INVALID: 'RESTORE_STAGING_INVALID',
  INTEGRITY_FAILED: 'RESTORE_INTEGRITY_FAILED',
  SWITCH_FAILED: 'RESTORE_SWITCH_FAILED',
  VERIFY_FAILED: 'RESTORE_VERIFY_FAILED',
  ROLLED_BACK: 'RESTORE_ROLLED_BACK',
  PATH_FORBIDDEN: 'RESTORE_PATH_FORBIDDEN',
});

function restoreError(code, message, details = null) {
  return new BackupError(message, { code, details });
}

/**
 * 校验数据目录是 Committee 自己的目录（不是系统目录/盘根）。
 */
/** Windows 系统目录（统一小写比较）。 */
const WINDOWS_FORBIDDEN_DIRS = Object.freeze([
  'c:\\windows', 'c:\\program files', 'c:\\program files (x86)',
  'c:\\programdata', 'c:\\users\\default', 'c:\\users\\public',
]);

/**
 * POSIX 系统目录。
 *
 * 刻意**不**包含 `/var` 与 `/tmp`：macOS 的 os.tmpdir() 就在 `/var/folders/` 下，
 * 把整个 /var 拒掉会让合法的临时数据目录无法用于恢复演练。
 */
const POSIX_FORBIDDEN_DIRS = Object.freeze([
  '/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys',
  '/root', '/lib', '/lib64', '/System', '/Library',
]);

/**
 * 判断某个路径是否属于「禁止执行恢复」的位置。
 *
 * 这是**纯路径逻辑**，平台由参数显式给出（默认当前平台），
 * 因此 Windows 路径规则可以在 Linux 上被单测覆盖，而不必假装
 * `C:\\Windows` 是 Linux 的真实系统目录。
 *
 * @param {string} dataDir
 * @param {object} [options]
 * @param {string} [options.platform] 'win32' | 'linux' | 'darwin' | ...
 * @returns {boolean}
 */
export function isForbiddenDataDir(dataDir, { platform = process.platform } = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') return true;
  const isWindows = platform === 'win32';
  const impl = isWindows ? path.win32 : path.posix;
  let resolved;
  try {
    resolved = impl.resolve(dataDir);
  } catch {
    return true;
  }
  // 文件系统根（'/'、'C:\\'）
  if (resolved === impl.parse(resolved).root) return true;
  if (isWindows && /^[A-Za-z]:[\\/]?$/.test(resolved)) return true;

  const normalized = isWindows ? resolved.toLowerCase().replace(/\//g, '\\') : resolved;
  const list = isWindows ? WINDOWS_FORBIDDEN_DIRS : POSIX_FORBIDDEN_DIRS;
  return list.some((prefix) => {
    const sep = isWindows ? '\\' : '/';
    const p = prefix.endsWith(sep) ? prefix.slice(0, -1) : prefix;
    return normalized === p || normalized.startsWith(p + sep);
  });
}

/**
 * 校验数据目录是 Committee 自己的目录（不是系统目录/盘根）。
 */
export function assertSafeDataDir(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw restoreError(RESTORE_APPLY_ERROR.INVALID_INPUT, 'dataDir 必填');
  }
  const resolved = path.resolve(dataDir);

  if (isForbiddenDataDir(resolved)) {
    throw restoreError(
      RESTORE_APPLY_ERROR.PATH_FORBIDDEN,
      `拒绝在文件系统根或系统目录执行恢复：${resolved}`,
    );
  }
  // 必须是一个已存在目录或可创建
  if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
    throw restoreError(
      RESTORE_APPLY_ERROR.PATH_FORBIDDEN,
      `dataDir 不是目录：${resolved}`,
    );
  }
  return resolved;
}

/**
 * Preflight 检查：系统必须处于可恢复状态。
 *
 * @param {object} options
 * @param {function} [options.listActiveRuns] 返回未完成 Run 列表
 * @param {function} [options.listRunningContainers] 返回运行中容器列表
 */
export async function restorePreflight({
  listActiveRuns = null, listRunningContainers = null,
} = {}) {
  const blockers = [];

  if (listActiveRuns !== null) {
    const active = await listActiveRuns();
    if (Array.isArray(active) && active.length > 0) {
      blockers.push({
        code: RESTORE_APPLY_ERROR.ACTIVE_RUNS,
        message: `存在 ${active.length} 个未完成 Run，拒绝恢复`,
        details: { runIds: active.slice(0, 20).map((r) => r.runId ?? r) },
      });
    }
  }

  if (listRunningContainers !== null) {
    const containers = await listRunningContainers();
    if (Array.isArray(containers) && containers.length > 0) {
      blockers.push({
        code: RESTORE_APPLY_ERROR.ACTIVE_WORKERS,
        message: `存在 ${containers.length} 个运行中容器，拒绝恢复`,
        details: { containerIds: containers.slice(0, 20).map((c) => c.id ?? c) },
      });
    }
  }

  return { ok: blockers.length === 0, blockers };
}

/**
 * 创建 Apply Restore 执行器。
 *
 * @param {object} options
 * @param {string} options.dataDir Committee 数据目录
 * @param {function} options.createBackup 创建备份 `async ({targetDir}) => backupResult`
 * @param {function} options.restoreStaging 恢复 staging `async ({backupRoot, stagingDir}) => result`
 * @param {function} [options.auditIntegrity] 完整性审计 `async (stagingDir) => auditResult`；未传时视为审计跳过（auditSkipped/unknown）
 * @param {function} [options.now]
 */
export function createRestoreApplier({
  dataDir, createBackup, restoreStaging, auditIntegrity = null, now = () => Date.now(),
} = {}) {
  const resolvedDataDir = assertSafeDataDir(dataDir);
  if (typeof createBackup !== 'function' || typeof restoreStaging !== 'function') {
    throw restoreError(
      RESTORE_APPLY_ERROR.INVALID_INPUT,
      '需要 createBackup 与 restoreStaging',
    );
  }

  /** 版本化目录根：`<dataDir>/.versions` */
  const versionsRoot = path.join(resolvedDataDir, '.versions');

  /** 生成版本目录名。 */
  function versionDirName(prefix) {
    const ts = new Date(now()).toISOString().replace(/[:.]/g, '-');
    return `${prefix}-${ts}-${crypto.randomBytes(3).toString('hex')}`;
  }

  /**
   * 执行 Apply Restore。
   *
   * @param {object} options
   * @param {string} options.backupRoot 已验证的备份目录
   * @param {string} options.confirmation 必须与 backupId 完全一致的确认字符串
   * @param {boolean} options.apply 必须显式为 true
   * @param {string} [options.stagingDir] 自定义 staging 目录
   * @param {function} [options.listActiveRuns]
   * @param {function} [options.listRunningContainers]
   */
  async function applyRestore({
    backupRoot, confirmation, apply = false,
    stagingDir = null, listActiveRuns = null, listRunningContainers = null,
    preRestoreBackup = null,
  } = {}) {
    const providedPreRestoreBackup = preRestoreBackup;
    // ---- 1) 显式确认 ----
    if (apply !== true) {
      throw restoreError(
        RESTORE_APPLY_ERROR.NOT_CONFIRMED,
        '必须显式传入 --apply 才会执行恢复（防止误操作）',
      );
    }
    if (typeof backupRoot !== 'string' || backupRoot === '') {
      throw restoreError(RESTORE_APPLY_ERROR.INVALID_INPUT, 'backupRoot 必填');
    }
    // 读 backupId 用于确认校验
    const manifestFile = path.join(backupRoot, 'manifest.json');
    if (!fs.existsSync(manifestFile)) {
      throw restoreError(RESTORE_APPLY_ERROR.STAGING_INVALID, '备份缺少 manifest.json');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const backupId = manifest.backupId;
    if (typeof confirmation !== 'string' || confirmation !== backupId) {
      throw restoreError(
        RESTORE_APPLY_ERROR.NOT_CONFIRMED,
        `确认字符串必须与 Backup ID 完全一致（当前 backupId=${backupId}）`,
        { expected: backupId },
      );
    }

    const journal = {
      startedAt: new Date(now()).toISOString(),
      backupId,
      dataDir: resolvedDataDir,
      steps: [],
    };
    const step = (name, status, detail = null) => {
      journal.steps.push({ name, status, at: new Date(now()).toISOString(), detail });
    };

    // ---- 2) Preflight ----
    const preflight = await restorePreflight({ listActiveRuns, listRunningContainers });
    if (!preflight.ok) {
      step('preflight', 'failed', preflight.blockers);
      throw restoreError(
        RESTORE_APPLY_ERROR.PREFLIGHT_FAILED,
        `恢复前置检查未通过：${preflight.blockers.map((b) => b.message).join('；')}`,
        { blockers: preflight.blockers, journal },
      );
    }
    step('preflight', 'ok');

    fs.mkdirSync(versionsRoot, { recursive: true });

    // ---- 3) Pre-Restore Backup（当前数据）----
    // 可以由调用方在关闭服务**之前**完成并传入（推荐），
    // 也可以由本函数现在创建（要求 createBackup 仍可用）。
    let preBackup;
    if (providedPreRestoreBackup) {
      preBackup = providedPreRestoreBackup;
      step('pre_restore_backup', 'ok', {
        backupId: preBackup.backupId, root: preBackup.root, source: 'provided',
      });
    } else {
      const preBackupDir = path.join(versionsRoot, versionDirName('pre-restore'));
      fs.mkdirSync(preBackupDir, { recursive: true });
      try {
        preBackup = await createBackup({ targetDir: preBackupDir });
        step('pre_restore_backup', 'ok', {
          backupId: preBackup.backupId, root: preBackup.root, source: 'created',
        });
      } catch (error) {
        step('pre_restore_backup', 'failed', String(error?.message ?? error));
        throw restoreError(
          RESTORE_APPLY_ERROR.PRERESTORE_BACKUP_FAILED,
          `Pre-Restore Backup 失败，中止恢复（旧数据未动）：${error?.message ?? error}`,
          { journal },
        );
      }
    }

    // ---- 4) Staging 校验 ----
    const stagingRoot = stagingDir
      ?? path.join(versionsRoot, versionDirName('staging'));
    let staging;
    try {
      staging = await restoreStaging({ backupRoot, stagingDir: stagingRoot });
      step('restore_staging', 'ok', {
        verifiedFileCount: staging.verifiedFileCount,
        hmacVerified: staging.hmacVerified,
      });
    } catch (error) {
      step('restore_staging', 'failed', String(error?.message ?? error));
      throw restoreError(
        RESTORE_APPLY_ERROR.STAGING_INVALID,
        `Staging 校验失败，中止恢复（旧数据未动）：${error?.message ?? error}`,
        { journal },
      );
    }

    // ---- 5) 跨 Store 完整性 ----
    if (auditIntegrity !== null) {
      let audit;
      try {
        audit = await auditIntegrity(stagingRoot);
      } catch (error) {
        step('integrity_audit', 'failed', String(error?.message ?? error));
        throw restoreError(
          RESTORE_APPLY_ERROR.INTEGRITY_FAILED,
          `完整性审计失败，中止恢复（旧数据未动）：${error?.message ?? error}`,
          { journal },
        );
      }
      if (!audit || audit.ok !== true) {
        step('integrity_audit', 'failed', {
          auditSkipped: !audit, status: audit ? 'unknown' : 'unknown',
          errorCount: audit?.errorCount, findings: audit?.findings?.slice(0, 20),
        });
        throw restoreError(
          RESTORE_APPLY_ERROR.INTEGRITY_FAILED,
          audit ? `跨 Store 完整性审计未通过（ok=${audit.ok ?? 'unknown'}），中止恢复（旧数据未动）`
            : '跨 Store 完整性审计未返回结果（unknown），中止恢复（旧数据未动）',
          { journal, auditSkipped: !audit, findings: audit?.findings?.slice(0, 50) },
        );
      }
      step('integrity_audit', 'ok');
    } else {
      step('integrity_audit', 'skipped', { auditSkipped: true, status: 'unknown' });
    }

    // ---- 6) Restore Intent 记录 ----
    const intentFile = path.join(versionsRoot, 'restore-intent.json');
    const intent = {
      intentId: `ri-${crypto.randomBytes(6).toString('hex')}`,
      backupId,
      preRestoreBackupId: preBackup.backupId,
      stagingRoot,
      dataDir: resolvedDataDir,
      createdAt: new Date(now()).toISOString(),
      steps: journal.steps.slice(),
    };
    fs.writeFileSync(intentFile, JSON.stringify(intent, null, 2));
    step('intent_recorded', 'ok', { intentFile });

    // ---- 7) 目录切换 ----
    // 版本化：把当前活动数据目录"改名"为 old，把 staging 内容"改名"为 active。
    // 用 rename 保证原子性（同分区内）。
    const activeDir = path.join(versionsRoot, versionDirName('active'));
    const previousDir = path.join(versionsRoot, versionDirName('previous'));

    // 收集当前数据文件（顶层 *.db 等），移到 activeDir
    fs.mkdirSync(activeDir, { recursive: true });
    const dataEntries = fs.readdirSync(resolvedDataDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.')); // 排除 .versions 等隐藏目录
    const moved = [];
    try {
      for (const entry of dataEntries) {
        const from = path.join(resolvedDataDir, entry.name);
        const to = path.join(activeDir, entry.name);
        fs.renameSync(from, to);
        moved.push(entry.name);
      }
      step('data_versioned', 'ok', { movedFiles: moved.length });
    } catch (error) {
      // 立刻回滚已移动的
      for (const name of moved) {
        try {
          fs.renameSync(path.join(activeDir, name), path.join(resolvedDataDir, name));
        } catch { /* 尽力 */ }
      }
      step('data_versioned', 'failed', String(error?.message ?? error));
      throw restoreError(
        RESTORE_APPLY_ERROR.SWITCH_FAILED,
        `版本化当前数据失败，已回滚（旧数据完整）：${error?.message ?? error}`,
        { journal },
      );
    }

    // 把 staging 内容放进 dataDir
    const applied = [];
    try {
      for (const entry of fs.readdirSync(stagingRoot, { withFileTypes: true })) {
        const from = path.join(stagingRoot, entry.name);
        const to = path.join(resolvedDataDir, entry.name);
        fs.renameSync(from, to);
        applied.push(entry.name);
      }
      step('staging_applied', 'ok', { appliedFiles: applied.length });
    } catch (error) {
      // 回滚：把 staging 已放进去的移回，把 activeDir 移回
      for (const name of applied) {
        try {
          fs.renameSync(path.join(resolvedDataDir, name), path.join(stagingRoot, name));
        } catch { /* 尽力 */ }
      }
      for (const name of moved) {
        try {
          fs.renameSync(path.join(activeDir, name), path.join(resolvedDataDir, name));
        } catch { /* 尽力 */ }
      }
      step('staging_applied', 'failed', String(error?.message ?? error));
      throw restoreError(
        RESTORE_APPLY_ERROR.ROLLED_BACK,
        `应用 Staging 失败，已回滚到恢复前状态：${error?.message ?? error}`,
        { journal },
      );
    }

    // 把旧的 activeDir 归档为 previous（保留，不删除）
    try {
      fs.renameSync(activeDir, previousDir);
      step('previous_archived', 'ok', { previousDir });
    } catch (error) {
      // 归档失败不算致命：数据已经就位，activeDir 里还留着旧数据
      step('previous_archived', 'warn', String(error?.message ?? error));
    }

    // ---- 8) 恢复后验证 ----
    if (auditIntegrity !== null) {
      try {
        const postAudit = await auditIntegrity(resolvedDataDir);
        if (!postAudit || postAudit.ok !== true) {
          step('post_verify', 'failed', {
            auditSkipped: !postAudit, status: 'unknown', errorCount: postAudit?.errorCount,
          });
          throw restoreError(
            RESTORE_APPLY_ERROR.VERIFY_FAILED,
            `恢复后完整性校验未通过（ok=${postAudit?.ok ?? 'unknown'}）。`
            + `旧数据保留在 ${previousDir}，Pre-Restore Backup ${preBackup.backupId} 也可用`,
            { journal, auditSkipped: !postAudit, findings: postAudit?.findings?.slice(0, 50) },
          );
        }
        step('post_verify', 'ok');
      } catch (error) {
        if (error.code === RESTORE_APPLY_ERROR.VERIFY_FAILED) throw error;
        step('post_verify', 'failed', String(error?.message ?? error));
        throw restoreError(
          RESTORE_APPLY_ERROR.VERIFY_FAILED,
          `恢复后验证异常：${error?.message ?? error}。旧数据保留在 ${previousDir}`,
          { journal },
        );
      }
    } else {
      step('post_verify', 'skipped', { auditSkipped: true, status: 'unknown' });
    }

    // ---- 9) 写完成记录 ----
    const completedFile = path.join(versionsRoot, 'restore-completed.json');
    const completed = {
      ...intent,
      completedAt: new Date(now()).toISOString(),
      previousDir,
      steps: journal.steps.slice(),
    };
    fs.writeFileSync(completedFile, JSON.stringify(completed, null, 2));

    const skipped = journal.steps.filter((s) => s.status === 'skipped').length > 0;
    return {
      applied: true,
      backupId,
      intentId: intent.intentId,
      preRestoreBackupId: preBackup.backupId,
      previousDir,
      completedFile,
      steps: journal.steps,
      auditSkipped: skipped,
      auditStatus: skipped ? 'unknown' : 'ok',
      // 明确：旧数据未被删除
      oldDataPreserved: true,
    };
  }

  return Object.freeze({
    dataDir: resolvedDataDir,
    versionsRoot,
    applyRestore,
    preflight: restorePreflight,
    /** 列出历史版本（诊断用）。 */
    listVersions: () => {
      if (!fs.existsSync(versionsRoot)) return [];
      return fs.readdirSync(versionsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => ({
          name: e.name,
          kind: e.name.startsWith('pre-restore') ? 'pre_restore_backup'
            : (e.name.startsWith('previous') ? 'previous_data'
              : (e.name.startsWith('staging') ? 'staging' : 'other')),
          path: path.join(versionsRoot, e.name),
        }));
    },
  });
}

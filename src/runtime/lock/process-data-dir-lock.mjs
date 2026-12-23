// 进程级数据目录锁（POC-10）。
//
// 目标：一个数据目录同一时刻只能有一个活动 Writer。
//
// 设计取舍：
// 1. 用 `mkdir` 做原子竞争 —— NTFS / POSIX 上目录创建都是原子的，
//    不需要「检查文件存在再创建」那类有 TOCTOU 窗口的写法。
// 2. 锁目录内写 `instance.json`；心跳用 tmp+rename 原子替换。
// 3. **不按时长自动接管**：心跳过期只说明「可能」死了，
//    PID 可能被复用，进程也可能只是被调度挂起。因此：
//      心跳过期 + PID 存活 → 必须人工判断（held_stale_heartbeat）
//      心跳过期 + PID 已死 → 可恢复，但要求精确 Instance ID（stale）
// 4. 无法判断归属（锁目录存在但记录缺失/损坏）→ 一律 fail-closed。
// 5. `inspect()` 不返回绝对路径，只返回 dataDirIdentity（目录路径的哈希前缀），
//    避免本机路径出现在日志、API 与界面。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const INSTANCE_LOCK_SCHEMA_VERSION = 1;
export const LOCK_DIR_NAME = '.committee-instance';
export const LOCK_FILE_NAME = 'instance.json';
export const DEFAULT_LEASE_MS = 60 * 1000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 20 * 1000;
export const MISSING_RECORD_ID = '(missing)';

export const INSTANCE_LOCK_STATE = Object.freeze({
  FREE: 'free',
  HELD: 'held',
  HELD_STALE_HEARTBEAT: 'held_stale_heartbeat',
  STALE: 'stale',
  CORRUPT: 'corrupt',
});

export const INSTANCE_LOCK_ERROR = Object.freeze({
  HELD: 'INSTANCE_LOCK_HELD',
  STALE: 'INSTANCE_LOCK_STALE',
  // PID 仍存活但心跳已过期：与「PID 已死的遗留锁」不是一回事，
  // 需要人工核验进程状态（可能是 PID 复用或进程挂起），因此单列一个码。
  HELD_STALE_HEARTBEAT: 'INSTANCE_LOCK_HELD_STALE_HEARTBEAT',
  CORRUPT: 'INSTANCE_LOCK_CORRUPT',
  NOT_HELD: 'INSTANCE_LOCK_NOT_HELD',
  OWNER_MISMATCH: 'INSTANCE_LOCK_OWNER_MISMATCH',
  INVALID_INPUT: 'INSTANCE_LOCK_INVALID_INPUT',
  RECOVER_CONFIRMATION: 'INSTANCE_LOCK_RECOVER_CONFIRMATION_REQUIRED',
  PATH_FORBIDDEN: 'INSTANCE_LOCK_PATH_FORBIDDEN',
});

export class InstanceLockError extends Error {
  constructor(message, { code = 'INSTANCE_LOCK_ERROR', details = null } = {}) {
    super(message);
    this.name = 'InstanceLockError';
    this.code = code;
    this.details = details;
  }
}

function lockError(code, message, details = null) {
  return new InstanceLockError(message, { code, details });
}

/** 同步睡眠（用于等待并发 acquire 的写记录窗口）。 */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* 忽略 */ }
}

/**
 * 判断 PID 是否存活。
 *
 * ESRCH = 不存在；EPERM = 存在但无权限（仍算存活）。
 * 其他错误无法判断 → 返回 null，调用方必须按「不确定」处理。
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

function dataDirIdentityOf(dataDir) {
  return crypto.createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 16);
}

function assertUsableDataDir(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw lockError(INSTANCE_LOCK_ERROR.INVALID_INPUT, 'dataDir 必填');
  }
  const resolved = path.resolve(dataDir);
  if (resolved === path.parse(resolved).root) {
    throw lockError(
      INSTANCE_LOCK_ERROR.PATH_FORBIDDEN,
      '拒绝在文件系统根目录建立实例锁',
      { dataDirIdentity: dataDirIdentityOf(resolved) },
    );
  }
  return resolved;
}

function writeFileAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/**
 * 创建数据目录锁句柄。
 */
export function createProcessDataDirLock({
  dataDir, appVersion = '0.0.0', leaseMs = DEFAULT_LEASE_MS,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  now = () => Date.now(), pid = process.pid,
} = {}) {
  const resolvedDataDir = assertUsableDataDir(dataDir);
  const lockDir = path.join(resolvedDataDir, LOCK_DIR_NAME);
  const lockFile = path.join(lockDir, LOCK_FILE_NAME);
  const dataDirIdentity = dataDirIdentityOf(resolvedDataDir);

  /** 本句柄持有的 instanceId（未获取成功前为 null）。 */
  let heldInstanceId = null;
  let heartbeatTimer = null;
  let acquiredAt = null;

  /** 读取锁记录；不存在返回 null；损坏抛 CORRUPT。 */
  function readRecord() {
    if (!fs.existsSync(lockFile)) return null;
    let raw;
    try {
      raw = fs.readFileSync(lockFile, 'utf8');
    } catch (error) {
      throw lockError(
        INSTANCE_LOCK_ERROR.CORRUPT,
        `实例锁记录不可读：${error?.code ?? error?.message}`,
        { dataDirIdentity },
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw lockError(INSTANCE_LOCK_ERROR.CORRUPT, '实例锁记录不是合法 JSON', { dataDirIdentity });
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.instanceId !== 'string'
      || !Number.isInteger(parsed.pid)) {
      throw lockError(INSTANCE_LOCK_ERROR.CORRUPT, '实例锁记录缺少必需字段', { dataDirIdentity });
    }
    return parsed;
  }

  function recordOf(instanceId) {
    const at = new Date(now()).toISOString();
    return {
      schemaVersion: INSTANCE_LOCK_SCHEMA_VERSION,
      instanceId,
      pid,
      processStartedAt: new Date(now() - Math.round(process.uptime() * 1000)).toISOString(),
      createdAt: acquiredAt ?? at,
      heartbeatAt: at,
      applicationVersion: String(appVersion),
      dataDirIdentity,
    };
  }

  /**
   * 观察当前锁状态（只读，不修改任何东西）。
   */
  function inspect() {
    const base = { dataDirIdentity, lockDirPresent: fs.existsSync(lockDir) };
    if (!base.lockDirPresent) {
      return { ...base, state: INSTANCE_LOCK_STATE.FREE, held: false };
    }

    let record;
    try {
      record = readRecord();
    } catch (error) {
      return {
        ...base,
        state: INSTANCE_LOCK_STATE.CORRUPT,
        held: true,
        corrupt: true,
        reason: error.message,
        needsManualRecovery: true,
        confirmInstanceId: MISSING_RECORD_ID,
      };
    }
    if (!record) {
      // mkdir 成功但记录未写完的窗口：短暂重试，仍无则判定损坏。
      for (let i = 0; i < 3 && !record; i += 1) {
        sleepSync(20);
        try { record = readRecord(); } catch { break; }
      }
      if (!record) {
        return {
          ...base,
          state: INSTANCE_LOCK_STATE.CORRUPT,
          held: true,
          corrupt: true,
          reason: '锁目录存在但没有实例记录',
          needsManualRecovery: true,
          confirmInstanceId: MISSING_RECORD_ID,
        };
      }
    }

    const alive = isProcessAlive(record.pid);
    const heartbeatAgeMs = Number.isFinite(Date.parse(record.heartbeatAt))
      ? now() - Date.parse(record.heartbeatAt)
      : Number.POSITIVE_INFINITY;
    const leaseExpired = heartbeatAgeMs > leaseMs;

    let state;
    if (alive === true && !leaseExpired) state = INSTANCE_LOCK_STATE.HELD;
    else if (alive === true) state = INSTANCE_LOCK_STATE.HELD_STALE_HEARTBEAT;
    else if (alive === false) state = INSTANCE_LOCK_STATE.STALE;
    else state = INSTANCE_LOCK_STATE.HELD_STALE_HEARTBEAT; // 无法判断存活 → 按不确定处理

    return {
      ...base,
      state,
      held: true,
      instanceId: record.instanceId,
      pid: record.pid,
      pidAlive: alive,
      pidReuseRisk: alive === true && leaseExpired,
      heartbeatAt: record.heartbeatAt,
      heartbeatAgeMs: Number.isFinite(heartbeatAgeMs) ? heartbeatAgeMs : null,
      leaseMs,
      leaseExpired,
      createdAt: record.createdAt,
      applicationVersion: record.applicationVersion ?? null,
      needsManualRecovery: state !== INSTANCE_LOCK_STATE.HELD,
      confirmInstanceId: record.instanceId,
      reason: state === INSTANCE_LOCK_STATE.STALE
        ? `持锁进程 ${record.pid} 已不存在（心跳 ${Math.round(heartbeatAgeMs / 1000)} 秒前）`
        : (state === INSTANCE_LOCK_STATE.HELD_STALE_HEARTBEAT
          ? `持锁进程 ${record.pid} 仍在运行但心跳已过期：可能是 PID 复用或进程挂起，需人工确认`
          : `已被实例 ${record.instanceId} 持有`),
    };
  }

  /**
   * 获取锁。
   *
   * @param {object} [options]
   * @param {string} [options.instanceId] 指定实例 ID（默认随机生成）
   * @param {boolean} [options.takeOverStale=false] 仅当 PID 已死时允许直接接管
   */
  function acquire({ instanceId = null, takeOverStale = false } = {}) {
    if (heldInstanceId !== null) {
      throw lockError(
        INSTANCE_LOCK_ERROR.HELD,
        `本句柄已持有实例锁：${heldInstanceId}`,
        { instanceId: heldInstanceId, dataDirIdentity },
      );
    }
    const effectiveId = instanceId ?? `inst-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    fs.mkdirSync(resolvedDataDir, { recursive: true });

    let created = false;
    try {
      fs.mkdirSync(lockDir);
      created = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    if (!created) {
      const observed = inspect();
      if (observed.state === INSTANCE_LOCK_STATE.STALE && takeOverStale === true) {
        // 只接管 PID 已确认死亡的锁：先确认再删除，删完重新竞争一次。
        const record = readRecord();
        if (!record || isProcessAlive(record.pid) !== false) {
          throw lockError(
            INSTANCE_LOCK_ERROR.STALE,
            '拒绝接管：无法确认持锁进程已死亡',
            { observed: sanitize(observed) },
          );
        }
        releaseStale(record);
        return acquire({ instanceId: effectiveId, takeOverStale: false });
      }
      if (observed.state === INSTANCE_LOCK_STATE.STALE) {
        throw lockError(
          INSTANCE_LOCK_ERROR.STALE,
          `发现遗留实例锁（${observed.instanceId}）：${observed.reason}。`
          + '本工具不会自动接管，请用 instance:recover 按提示确认',
          { observed: sanitize(observed) },
        );
      }
      if (observed.state === INSTANCE_LOCK_STATE.HELD_STALE_HEARTBEAT) {
        // 不是普通占用：持锁 PID 仍存活但心跳已过期（PID 复用或进程挂起）。
        // 报 HELD 会让运维以为是正常占用而不去人工核验，因此单列。
        throw lockError(
          INSTANCE_LOCK_ERROR.HELD_STALE_HEARTBEAT,
          `数据目录被实例 ${observed.instanceId} 持有，但其心跳已过期`
          + `（pid ${observed.pid} 仍存活）：可能是 PID 复用或进程挂起，拒绝自动接管。`
          + '请确认该进程状态后用 instance:recover 按提示恢复',
          { observed: sanitize(observed) },
        );
      }
      if (observed.state === INSTANCE_LOCK_STATE.CORRUPT) {
        throw lockError(
          INSTANCE_LOCK_ERROR.CORRUPT,
          `实例锁状态无法判断：${observed.reason}。拒绝继续（fail-closed）`,
          { observed: sanitize(observed) },
        );
      }
      throw lockError(
        INSTANCE_LOCK_ERROR.HELD,
        `数据目录已被另一个实例持有（${observed.instanceId ?? 'unknown'}，pid ${observed.pid ?? '?'}）`,
        { observed: sanitize(observed) },
      );
    }

    acquiredAt = new Date(now()).toISOString();
    try {
      fs.writeFileSync(lockFile, JSON.stringify(recordOf(effectiveId), null, 2), { flag: 'wx' });
    } catch (error) {
      // 写记录失败：把自己刚创建的目录收回，避免留下损坏锁。
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      throw lockError(
        INSTANCE_LOCK_ERROR.CORRUPT,
        `写入实例记录失败：${error?.code ?? error?.message}`,
        { dataDirIdentity },
      );
    }

    heldInstanceId = effectiveId;
    return {
      instanceId: effectiveId,
      dataDirIdentity,
      acquiredAt,
      leaseMs,
      applicationVersion: String(appVersion),
    };
  }

  /** 心跳：原子重写心跳时间。 */
  function heartbeat() {
    if (heldInstanceId === null) {
      throw lockError(INSTANCE_LOCK_ERROR.NOT_HELD, '未持有实例锁，不能发送心跳');
    }
    const current = readRecord();
    if (!current || current.instanceId !== heldInstanceId) {
      throw lockError(
        INSTANCE_LOCK_ERROR.OWNER_MISMATCH,
        '实例锁已被他人替换，停止心跳',
        { instanceId: heldInstanceId, observed: current?.instanceId ?? MISSING_RECORD_ID },
      );
    }
    writeFileAtomic(lockFile, JSON.stringify({ ...current, heartbeatAt: new Date(now()).toISOString() }, null, 2));
    return { instanceId: heldInstanceId, heartbeatAt: new Date(now()).toISOString() };
  }

  /** 启动定时心跳（unref，不阻止进程退出）。 */
  function startHeartbeat() {
    if (heartbeatTimer !== null) return () => {};
    heartbeatTimer = setInterval(() => {
      try { heartbeat(); } catch { /* 由 inspect 暴露 */ }
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    return () => stopHeartbeat();
  }

  function stopHeartbeat() {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  /** 释放：只删自己的锁；instanceId 不匹配一律拒绝。 */
  function release({ instanceId = null } = {}) {
    stopHeartbeat();
    // 关键：未持有锁的句柄不得释放任何锁。
    // 此前 expected 为 null 时会跳过归属校验并直接删除锁目录，
    // 等于让一个从未 acquire 成功的实例（或误用调用方）拆掉别人正在用的锁。
    if (heldInstanceId === null && instanceId === null) {
      throw lockError(
        INSTANCE_LOCK_ERROR.NOT_HELD,
        '本句柄未持有实例锁，拒绝释放',
        { dataDirIdentity },
      );
    }
    if (!fs.existsSync(lockDir)) {
      heldInstanceId = null;
      return { released: false, reason: 'not_held' };
    }
    let record = null;
    try { record = readRecord(); } catch { record = null; }
    // 未持有句柄却显式指定 instanceId：只允许释放**完全一致**的那一把。
    if (heldInstanceId === null && record && record.instanceId !== instanceId) {
      throw lockError(
        INSTANCE_LOCK_ERROR.OWNER_MISMATCH,
        '拒绝释放他人持有的实例锁',
        { expected: instanceId, actual: record.instanceId },
      );
    }
    const expected = instanceId ?? heldInstanceId;
    if (expected !== null && record && record.instanceId !== expected) {
      throw lockError(
        INSTANCE_LOCK_ERROR.OWNER_MISMATCH,
        '拒绝释放他人持有的实例锁',
        { expected, actual: record.instanceId },
      );
    }
    const result = releaseStale(record);
    heldInstanceId = null;
    return { released: true, ...result };
  }

  /** 内部：删除锁目录（仅用于已确认的接管/自身释放）。 */
  function releaseStale(record) {
    let removedFile = false;
    if (fs.existsSync(lockFile)) {
      try { fs.unlinkSync(lockFile); removedFile = true; } catch { /* 忽略 */ }
    }
    try { fs.rmdirSync(lockDir); } catch (error) {
      if (error?.code !== 'ENOENT') {
        // 目录非空（残留 tmp 文件）：先清再删，仍失败则报告。
        try {
          for (const entry of fs.readdirSync(lockDir)) {
            try { fs.unlinkSync(path.join(lockDir, entry)); } catch { /* 忽略 */ }
          }
          fs.rmdirSync(lockDir);
        } catch (inner) {
          throw lockError(
            INSTANCE_LOCK_ERROR.CORRUPT,
            `无法清理实例锁目录：${inner?.code ?? inner?.message}`,
            { dataDirIdentity, recordInstanceId: record?.instanceId ?? null },
          );
        }
      }
    }
    return { removedFile, instanceId: record?.instanceId ?? null };
  }

  /**
   * 人工恢复。
   *
   * 必须提供与当前记录完全一致的 Instance ID（记录缺失时为 `(missing)`）。
   * PID 存活（即使心跳过期）时一律拒绝，除非调用方明确 force。
   */
  function recover({ confirmInstanceId, force = false } = {}) {
    const observed = inspect();
    if (observed.state === INSTANCE_LOCK_STATE.FREE) {
      return { recovered: false, reason: 'free' };
    }
    const expected = observed.confirmInstanceId ?? MISSING_RECORD_ID;
    if (confirmInstanceId !== expected) {
      throw lockError(
        INSTANCE_LOCK_ERROR.RECOVER_CONFIRMATION,
        `恢复确认不匹配：需要 --confirm-instance-id ${expected}`,
        { required: expected, observed: sanitize(observed) },
      );
    }
    if (observed.state === INSTANCE_LOCK_STATE.HELD) {
      throw lockError(
        INSTANCE_LOCK_ERROR.HELD,
        '实例锁正在被活动进程持有，拒绝恢复',
        { observed: sanitize(observed) },
      );
    }
    if (observed.state === INSTANCE_LOCK_STATE.HELD_STALE_HEARTBEAT && force !== true) {
      throw lockError(
        INSTANCE_LOCK_ERROR.STALE,
        `持锁进程 ${observed.pid} 仍存活但心跳过期：请先确认该进程状态`
        + '（PID 复用或进程挂起都可能导致本判断失真），确认后再加 --force',
        { observed: sanitize(observed) },
      );
    }
    const record = readRecord();
    releaseStale(record);
    return { recovered: true, instanceId: record?.instanceId ?? null, state: observed.state };
  }

  return Object.freeze({
    dataDirIdentity,
    lockDirName: LOCK_DIR_NAME,
    leaseMs,
    get instanceId() { return heldInstanceId; },
    get held() { return heldInstanceId !== null; },
    inspect,
    acquire,
    heartbeat,
    startHeartbeat,
    stopHeartbeat,
    release,
    recover,
  });
}

/** 对外返回的状态一律不带绝对路径。 */
function sanitize(observed) {
  if (!observed) return null;
  const { lockDirPresent, ...rest } = observed;
  return rest;
}

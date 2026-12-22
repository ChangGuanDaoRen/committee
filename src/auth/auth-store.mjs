// Auth Store（POC-08）。
//
// 独立 SQLite（auth.db），与 org.db / tool-journal.db / runtime.db / knowledge.db 分离。
// 职责：WebAuthn 凭据、会话、challenge、登录审计、Root Enrollment 状态。
//
// 安全边界（必须诚实）：
// - 本库为明文 SQLite（同 POC-07 结论，SQLite 全库加密未落地）。
// - 会话只存 sessionId 的 SHA-256，不存原始 ID。
// - 凭据只存公钥，私钥永远在认证器里，从不进入本库。

import crypto from 'node:crypto';
import { openDatabase } from '../persistence/database-adapter.mjs';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { authDomainError, AUTH_DOMAIN_ERROR } from './auth-errors.mjs';

export const AUTH_DB_SCHEMA_VERSION = 1;
export const AUTH_POLICY_VERSION = 'poc-08-auth-policy-v1';

/** Challenge 用途。 */
export const CHALLENGE_PURPOSE = Object.freeze({
  REGISTRATION: 'registration',
  AUTHENTICATION: 'authentication',
  ROOT_ENROLLMENT: 'root_enrollment',
});

/** 凭据状态。 */
export const CREDENTIAL_STATUS = Object.freeze({
  ACTIVE: 'active',
  REVOKED: 'revoked',
  SUSPENDED: 'suspended',
});

/** 会话状态。 */
export const SESSION_STATUS = Object.freeze({
  ACTIVE: 'active',
  REVOKED: 'revoked',
  EXPIRED: 'expired',
});

/** 审计事件类型。 */
export const AUTH_AUDIT_EVENT = Object.freeze({
  REGISTRATION_STARTED: 'registration_started',
  REGISTRATION_SUCCEEDED: 'registration_succeeded',
  REGISTRATION_FAILED: 'registration_failed',
  AUTHENTICATION_STARTED: 'authentication_started',
  AUTHENTICATION_SUCCEEDED: 'authentication_succeeded',
  AUTHENTICATION_FAILED: 'authentication_failed',
  SESSION_CREATED: 'session_created',
  SESSION_REVOKED: 'session_revoked',
  CREDENTIAL_REVOKED: 'credential_revoked',
  ROOT_ENROLLED: 'root_enrolled',
  ENROLLMENT_BLOCKED: 'enrollment_blocked',
  RATE_LIMITED: 'rate_limited',
  ORIGIN_REJECTED: 'origin_rejected',
});

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function nowIso() { return new Date().toISOString(); }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS auth_credential (
  credential_id      TEXT PRIMARY KEY,
  principal_id       TEXT NOT NULL,
  public_key         BLOB NOT NULL,
  counter            INTEGER NOT NULL DEFAULT 0,
  transports         TEXT NOT NULL DEFAULT '[]',
  device_type        TEXT,
  backed_up          INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'active',
  label              TEXT NOT NULL DEFAULT '',
  created_at         TEXT NOT NULL,
  last_used_at       TEXT,
  revoked_at         TEXT,
  revoked_reason     TEXT
);
CREATE INDEX IF NOT EXISTS idx_cred_principal ON auth_credential(principal_id, status);

CREATE TABLE IF NOT EXISTS auth_challenge (
  challenge_hash     TEXT PRIMARY KEY,
  purpose            TEXT NOT NULL,
  principal_id       TEXT,
  payload            TEXT NOT NULL DEFAULT '{}',
  created_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  expires_at_ms      INTEGER NOT NULL,
  consumed_at        TEXT,
  consumed_by        TEXT
);
CREATE INDEX IF NOT EXISTS idx_challenge_expires ON auth_challenge(expires_at_ms);

CREATE TABLE IF NOT EXISTS auth_session (
  session_hash       TEXT PRIMARY KEY,
  principal_id       TEXT NOT NULL,
  credential_id      TEXT,
  created_at         TEXT NOT NULL,
  last_seen_at       TEXT NOT NULL,
  absolute_expires_ms INTEGER NOT NULL,
  idle_expires_ms    INTEGER NOT NULL,
  status             TEXT NOT NULL DEFAULT 'active',
  revoked_at         TEXT,
  revoked_reason     TEXT,
  user_agent         TEXT NOT NULL DEFAULT '',
  remote_addr        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_session_principal ON auth_session(principal_id, status);

CREATE TABLE IF NOT EXISTS auth_audit (
  audit_id           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type         TEXT NOT NULL,
  principal_id       TEXT,
  credential_id      TEXT,
  occurred_at        TEXT NOT NULL,
  detail             TEXT NOT NULL DEFAULT '{}',
  outcome            TEXT NOT NULL DEFAULT 'ok'
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON auth_audit(occurred_at);

CREATE TABLE IF NOT EXISTS auth_state (
  key                TEXT PRIMARY KEY,
  value              TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_rate_limit (
  bucket_key         TEXT PRIMARY KEY,
  failures           INTEGER NOT NULL DEFAULT 0,
  first_failure_ms   INTEGER NOT NULL,
  locked_until_ms    INTEGER,
  updated_at         TEXT NOT NULL
);
`;

const APPEND_ONLY_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS auth_audit_no_update
BEFORE UPDATE ON auth_audit
BEGIN SELECT RAISE(ABORT, 'auth_audit is append-only'); END;

CREATE TRIGGER IF NOT EXISTS auth_audit_no_delete
BEFORE DELETE ON auth_audit
BEGIN SELECT RAISE(ABORT, 'auth_audit is append-only'); END;
`;

/**
 * 打开 Auth Store。
 *
 * @param {object} options
 * @param {string} options.file
 * @param {number} [options.busyTimeoutMs]
 * @param {function} [options.now]
 */
export function openAuthStore({ file, busyTimeoutMs = 5000, now = () => Date.now() } = {}) {
  if (typeof file !== 'string' || file === '') {
    throw authDomainError(AUTH_DOMAIN_ERROR.INVALID_INPUT, 'Auth Store 路径不能为空');
  }
  const db = openDatabase(file, { busyTimeoutMs });

  const versionRow = db.get('PRAGMA user_version');
  const existing = Number(versionRow?.user_version ?? 0);
  if (existing > AUTH_DB_SCHEMA_VERSION) {
    db.close();
    throw authDomainError(
      AUTH_DOMAIN_ERROR.STORE_ERROR,
      `auth.db 版本 ${existing} 高于本程序支持的 ${AUTH_DB_SCHEMA_VERSION}`,
    );
  }

  db.exec(SCHEMA);
  db.exec(APPEND_ONLY_TRIGGERS);
  if (existing < AUTH_DB_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${AUTH_DB_SCHEMA_VERSION}`);
  }

  // ---- 内部工具 ----

  function audit({ eventType, principalId = null, credentialId = null, detail = {}, outcome = 'ok' }) {
    db.run(`INSERT INTO auth_audit (event_type, principal_id, credential_id, occurred_at, detail, outcome)
       VALUES (?, ?, ?, ?, ?, ?)`, eventType, principalId, credentialId, nowIso(), canonicalJson(detail), outcome);
  }

  function getState(key) {
    const row = db.get('SELECT value FROM auth_state WHERE key = ?', key);
    return row ? row.value : null;
  }

  function setState(key, value) {
    db.run(`INSERT INTO auth_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, String(value), nowIso());
  }

  // ---- Challenge ----

  /**
   * 创建一次性 Challenge。
   *
   * 库里只存 challenge 的 SHA-256，原始 challenge 只返回给调用方一次。
   */
  function createChallenge({
    purpose, principalId = null, payload = {}, ttlMs = 5 * 60 * 1000,
    challengeOverride = null,
  }) {
    if (!Object.values(CHALLENGE_PURPOSE).includes(purpose)) {
      throw authDomainError(AUTH_DOMAIN_ERROR.INVALID_INPUT, `未知 challenge 用途：${purpose}`);
    }
    // WebAuthn challenge 是 base64url 随机串；这里直接生成 32 字节。
    // challengeOverride 用于登记由 @simplewebauthn/server 生成的 challenge，
    // 保证「库里存的」与「要验证的」是同一个值。
    const challenge = typeof challengeOverride === 'string' && challengeOverride !== ''
      ? challengeOverride
      : crypto.randomBytes(32).toString('base64url');
    const challengeHash = sha256(challenge);
    const createdAtMs = now();
    const expiresAtMs = createdAtMs + ttlMs;
    db.run(`INSERT INTO auth_challenge
       (challenge_hash, purpose, principal_id, payload, created_at, expires_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`, challengeHash, purpose, principalId, canonicalJson(payload), new Date(createdAtMs).toISOString(), new Date(expiresAtMs).toISOString(), expiresAtMs);
    return { challenge, challengeHash, expiresAtMs, purpose };
  }

  /**
   * 消费 Challenge（一次性）。
   *
   * 必须同时校验：存在、用途匹配、未过期、未消费。
   * 消费成功后立即写入 consumed_at，后续再提交同一 challenge 一律拒绝。
   */
  function consumeChallenge({ challenge, purpose, principalId = null, consumedBy = null }) {
    if (typeof challenge !== 'string' || challenge === '') {
      throw authDomainError(AUTH_DOMAIN_ERROR.CHALLENGE_NOT_FOUND, '缺少 challenge');
    }
    const hash = sha256(challenge);
    const row = db.get('SELECT * FROM auth_challenge WHERE challenge_hash = ?', hash);
    if (!row) {
      throw authDomainError(AUTH_DOMAIN_ERROR.CHALLENGE_NOT_FOUND, 'Challenge 不存在或已被清理');
    }
    if (row.purpose !== purpose) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.CHALLENGE_PURPOSE_MISMATCH,
        `Challenge 用途不匹配（期望 ${purpose}，实际 ${row.purpose}）`,
      );
    }
    if (row.consumed_at !== null) {
      throw authDomainError(AUTH_DOMAIN_ERROR.CHALLENGE_CONSUMED, 'Challenge 已被使用（防重放）');
    }
    if (now() >= Number(row.expires_at_ms)) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.CHALLENGE_EXPIRED,
        `Challenge 已过期（${row.expires_at}）`,
      );
    }
    if (principalId !== null && row.principal_id !== null && row.principal_id !== principalId) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.CHALLENGE_PURPOSE_MISMATCH,
        'Challenge 不属于该主体',
      );
    }
    const changes = db.run(`UPDATE auth_challenge SET consumed_at = ?, consumed_by = ?
       WHERE challenge_hash = ? AND consumed_at IS NULL`, nowIso(), consumedBy, hash);
    if (Number(changes?.changes ?? 0) !== 1) {
      // 并发下被别人先消费
      throw authDomainError(AUTH_DOMAIN_ERROR.CHALLENGE_CONSUMED, 'Challenge 已被并发消费');
    }
    return {
      challengeHash: hash,
      purpose: row.purpose,
      principalId: row.principal_id,
      payload: JSON.parse(row.payload || '{}'),
    };
  }

  function purgeExpiredChallenges() {
    const result = db.run('DELETE FROM auth_challenge WHERE expires_at_ms < ?', now());
    return Number(result?.changes ?? 0);
  }

  // ---- Credential ----

  function addCredential({
    credentialId, principalId, publicKey, counter = 0,
    transports = [], deviceType = null, backedUp = false, label = '',
  }) {
    if (!credentialId || !principalId || !publicKey) {
      throw authDomainError(AUTH_DOMAIN_ERROR.INVALID_INPUT, 'credentialId/principalId/publicKey 必填');
    }
    const existing = db.get('SELECT credential_id FROM auth_credential WHERE credential_id = ?', credentialId);
    if (existing) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.CREDENTIAL_DUPLICATE,
        `凭据已存在：${String(credentialId).slice(0, 24)}`,
      );
    }
    db.run(`INSERT INTO auth_credential
       (credential_id, principal_id, public_key, counter, transports, device_type, backed_up, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, credentialId, principalId, publicKey, counter, canonicalJson(transports), deviceType, backedUp ? 1 : 0, label, nowIso());
    return { credentialId, principalId, status: CREDENTIAL_STATUS.ACTIVE };
  }

  function getCredential(credentialId) {
    const row = db.get('SELECT * FROM auth_credential WHERE credential_id = ?', credentialId);
    if (!row) return null;
    return {
      credentialId: row.credential_id,
      principalId: row.principal_id,
      publicKey: row.public_key,
      counter: Number(row.counter),
      transports: JSON.parse(row.transports || '[]'),
      deviceType: row.device_type,
      backedUp: Number(row.backed_up) === 1,
      status: row.status,
      label: row.label,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
      revokedReason: row.revoked_reason,
    };
  }

  function listCredentials({ principalId = null, includeRevoked = false } = {}) {
    const clauses = [];
    const params = [];
    if (principalId !== null) { clauses.push('principal_id = ?'); params.push(principalId); }
    if (!includeRevoked) { clauses.push("status = 'active'"); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.all(`SELECT * FROM auth_credential ${where} ORDER BY created_at DESC`, ...params)
      .map((row) => ({
        credentialId: row.credential_id,
        principalId: row.principal_id,
        counter: Number(row.counter),
        status: row.status,
        label: row.label,
        deviceType: row.device_type,
        backedUp: Number(row.backed_up) === 1,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        // 不返回 publicKey（调用方按需用 getCredential）
      }));
  }

  /** 更新签名计数器。必须单调递增，回退视为克隆攻击。 */
  function updateCounter({ credentialId, newCounter }) {
    const row = db.get('SELECT counter FROM auth_credential WHERE credential_id = ?', credentialId);
    if (!row) throw authDomainError(AUTH_DOMAIN_ERROR.CREDENTIAL_NOT_FOUND, '凭据不存在');
    const old = Number(row.counter);
    if (newCounter !== 0 && newCounter <= old) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.COUNTER_REGRESSION,
        `签名计数器回退（旧 ${old}，新 ${newCounter}），疑似凭据被克隆`,
      );
    }
    db.run('UPDATE auth_credential SET counter = ?, last_used_at = ? WHERE credential_id = ?', newCounter, nowIso(), credentialId);
  }

  /** 修改凭据设备标签（只改标签，不动公钥/计数器）。 */
  function renameCredential({ credentialId, label }) {
    const result = db.run(
      'UPDATE auth_credential SET label = ? WHERE credential_id = ?',
      String(label ?? '').slice(0, 60), credentialId,
    );
    if (Number(result?.changes ?? 0) !== 1) {
      throw authDomainError(AUTH_DOMAIN_ERROR.CREDENTIAL_NOT_FOUND, '凭据不存在');
    }
    return true;
  }

  function revokeCredential({ credentialId, reason = '' }) {
    const result = db.run(`UPDATE auth_credential SET status = 'revoked', revoked_at = ?, revoked_reason = ?
       WHERE credential_id = ? AND status = 'active'`, nowIso(), reason, credentialId);
    if (Number(result?.changes ?? 0) !== 1) {
      throw authDomainError(AUTH_DOMAIN_ERROR.CREDENTIAL_NOT_FOUND, '凭据不存在或已撤销');
    }
    // 连带撤销该凭据签发的会话
    const revokedSessions = db.run(`UPDATE auth_session SET status = 'revoked', revoked_at = ?, revoked_reason = ?
       WHERE credential_id = ? AND status = 'active'`, nowIso(), 'credential_revoked', credentialId);
    audit({
      eventType: AUTH_AUDIT_EVENT.CREDENTIAL_REVOKED,
      credentialId, detail: { reason, revokedSessions: Number(revokedSessions?.changes ?? 0) },
    });
    return { revoked: true, revokedSessions: Number(revokedSessions?.changes ?? 0) };
  }

  // ---- Session ----

  /**
   * 创建会话。库里只存 sessionId 的 SHA-256。
   */
  function createSession({
    sessionId, principalId, credentialId = null,
    absoluteTtlMs = 8 * 60 * 60 * 1000, idleTtlMs = 30 * 60 * 1000,
    userAgent = '', remoteAddr = '',
  }) {
    if (!sessionId || !principalId) {
      throw authDomainError(AUTH_DOMAIN_ERROR.INVALID_INPUT, 'sessionId/principalId 必填');
    }
    const sessionHash = sha256(sessionId);
    const at = now();
    db.run(`INSERT INTO auth_session
       (session_hash, principal_id, credential_id, created_at, last_seen_at,
        absolute_expires_ms, idle_expires_ms, status, user_agent, remote_addr)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`, sessionHash, principalId, credentialId, new Date(at).toISOString(), new Date(at).toISOString(), at + absoluteTtlMs, at + idleTtlMs, String(userAgent).slice(0, 256), String(remoteAddr).slice(0, 64));
    audit({
      eventType: AUTH_AUDIT_EVENT.SESSION_CREATED,
      principalId, credentialId, detail: { absoluteTtlMs, idleTtlMs },
    });
    return { sessionHash, absoluteExpiresMs: at + absoluteTtlMs, idleExpiresMs: at + idleTtlMs };
  }

  /**
   * 校验会话。同时检查绝对过期与空闲过期，并滑动更新 last_seen。
   */
  function validateSession({ sessionId, idleTtlMs = null }) {
    const sessionHash = sha256(sessionId);
    const row = db.get('SELECT * FROM auth_session WHERE session_hash = ?', sessionHash);
    if (!row) throw authDomainError(AUTH_DOMAIN_ERROR.SESSION_NOT_FOUND, '会话不存在');
    if (row.status !== SESSION_STATUS.ACTIVE) {
      throw authDomainError(AUTH_DOMAIN_ERROR.SESSION_REVOKED, `会话状态：${row.status}`);
    }
    const at = now();
    if (at >= Number(row.absolute_expires_ms)) {
      db.run("UPDATE auth_session SET status = 'expired' WHERE session_hash = ?", sessionHash);
      throw authDomainError(AUTH_DOMAIN_ERROR.SESSION_EXPIRED, '会话已过绝对过期时间');
    }
    if (at >= Number(row.idle_expires_ms)) {
      db.run("UPDATE auth_session SET status = 'expired' WHERE session_hash = ?", sessionHash);
      throw authDomainError(AUTH_DOMAIN_ERROR.SESSION_EXPIRED, '会话已过空闲过期时间');
    }
    const nextIdle = idleTtlMs ? at + idleTtlMs : Number(row.idle_expires_ms);
    db.run('UPDATE auth_session SET last_seen_at = ?, idle_expires_ms = ? WHERE session_hash = ?', new Date(at).toISOString(), nextIdle, sessionHash);
    return {
      sessionHash,
      principalId: row.principal_id,
      credentialId: row.credential_id,
      createdAt: row.created_at,
    };
  }

  function revokeSession({ sessionId, reason = '' }) {
    const sessionHash = sha256(sessionId);
    const result = db.run(`UPDATE auth_session SET status = 'revoked', revoked_at = ?, revoked_reason = ?
       WHERE session_hash = ? AND status = 'active'`, nowIso(), reason, sessionHash);
    if (Number(result?.changes ?? 0) !== 1) {
      throw authDomainError(AUTH_DOMAIN_ERROR.SESSION_NOT_FOUND, '会话不存在或已撤销');
    }
    audit({ eventType: AUTH_AUDIT_EVENT.SESSION_REVOKED, detail: { reason } });
    return { revoked: true };
  }

  function listSessions({ principalId = null, activeOnly = true } = {}) {
    const clauses = [];
    const params = [];
    if (principalId !== null) { clauses.push('principal_id = ?'); params.push(principalId); }
    if (activeOnly) { clauses.push("status = 'active'"); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.all(`SELECT session_hash, principal_id, credential_id, created_at, last_seen_at,
              absolute_expires_ms, idle_expires_ms, status, revoked_at, revoked_reason
       FROM auth_session ${where} ORDER BY created_at DESC`, ...params).map((row) => ({
      // 只返回 hash 前 16 位，够诊断但不可用于登录
      sessionRef: row.session_hash.slice(0, 16),
      principalId: row.principal_id,
      credentialId: row.credential_id,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      absoluteExpiresMs: Number(row.absolute_expires_ms),
      idleExpiresMs: Number(row.idle_expires_ms),
      status: row.status,
      revokedAt: row.revoked_at,
      revokedReason: row.revoked_reason,
    }));
  }

  // ---- Rate limit ----

  function recordFailure({ bucketKey, windowMs = 5 * 60 * 1000, maxFailures = 5, lockMs = 5 * 60 * 1000 }) {
    const row = db.get('SELECT * FROM auth_rate_limit WHERE bucket_key = ?', bucketKey);
    const at = now();
    if (!row) {
      db.run(`INSERT INTO auth_rate_limit (bucket_key, failures, first_failure_ms, locked_until_ms, updated_at)
         VALUES (?, 1, ?, NULL, ?)`, bucketKey, at, nowIso());
      return { failures: 1, locked: false };
    }
    // 窗口外重置
    const withinWindow = at - Number(row.first_failure_ms) < windowMs;
    const failures = withinWindow ? Number(row.failures) + 1 : 1;
    const firstFailureMs = withinWindow ? Number(row.first_failure_ms) : at;
    const lockedUntil = failures >= maxFailures ? at + lockMs : null;
    db.run(`UPDATE auth_rate_limit SET failures = ?, first_failure_ms = ?, locked_until_ms = ?, updated_at = ?
       WHERE bucket_key = ?`, failures, firstFailureMs, lockedUntil, nowIso(), bucketKey);
    if (lockedUntil !== null) {
      audit({
        eventType: AUTH_AUDIT_EVENT.RATE_LIMITED,
        detail: { bucketKey, failures, lockedUntilMs: lockedUntil }, outcome: 'blocked',
      });
    }
    return { failures, locked: lockedUntil !== null, lockedUntilMs: lockedUntil };
  }

  function checkRateLimit({ bucketKey }) {
    const row = db.get('SELECT * FROM auth_rate_limit WHERE bucket_key = ?', bucketKey);
    if (!row) return { locked: false };
    const lockedUntil = row.locked_until_ms === null ? null : Number(row.locked_until_ms);
    if (lockedUntil !== null && now() < lockedUntil) {
      return { locked: true, lockedUntilMs: lockedUntil, failures: Number(row.failures) };
    }
    return { locked: false, failures: Number(row.failures) };
  }

  function clearRateLimit({ bucketKey }) {
    db.run('DELETE FROM auth_rate_limit WHERE bucket_key = ?', bucketKey);
  }

  // ---- Root Enrollment 状态 ----

  function getRootEnrollmentState() {
    const enrolled = getState('root_enrollment_status');
    const closed = getState('enrollment_closed');
    return {
      status: enrolled ?? 'not_enrolled',
      enrollmentClosed: closed === 'true',
      enrolledPrincipalId: getState('root_principal_id'),
      enrolledAt: getState('root_enrolled_at'),
      policyVersion: getState('auth_policy_version') ?? AUTH_POLICY_VERSION,
    };
  }

  /** 标记 Root 已注册。只能成功一次。 */
  function markRootEnrolled({ principalId }) {
    if (getState('root_enrollment_status') === 'enrolled') {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.ROOT_ALREADY_ENROLLED,
        'Root 已注册，不允许重复注册',
      );
    }
    setState('root_enrollment_status', 'enrolled');
    setState('root_principal_id', principalId);
    setState('root_enrolled_at', nowIso());
    setState('enrollment_closed', 'true');
    setState('auth_policy_version', AUTH_POLICY_VERSION);
    audit({
      eventType: AUTH_AUDIT_EVENT.ROOT_ENROLLED,
      principalId, detail: { policyVersion: AUTH_POLICY_VERSION },
    });
  }

  function listAudit({ limit = 100, eventType = null } = {}) {
    const clauses = [];
    const params = [];
    if (eventType !== null) { clauses.push('event_type = ?'); params.push(eventType); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(Math.max(Number(limit) || 100, 1), 1000));
    return db.all(`SELECT audit_id, event_type, principal_id, credential_id, occurred_at, detail, outcome
       FROM auth_audit ${where} ORDER BY audit_id DESC LIMIT ?`, ...params).map((row) => ({
      auditId: Number(row.audit_id),
      eventType: row.event_type,
      principalId: row.principal_id,
      credentialId: row.credential_id,
      occurredAt: row.occurred_at,
      detail: JSON.parse(row.detail || '{}'),
      outcome: row.outcome,
    }));
  }

  function checkIntegrity() {
    return {
      ok: db.get('PRAGMA integrity_check')?.integrity_check === 'ok',
      credentialCount: Number(db.get('SELECT COUNT(*) AS c FROM auth_credential')?.c ?? 0),
      activeCredentialCount: Number(
        db.get("SELECT COUNT(*) AS c FROM auth_credential WHERE status = 'active'")?.c ?? 0,
      ),
      sessionCount: Number(db.get('SELECT COUNT(*) AS c FROM auth_session')?.c ?? 0),
      activeSessionCount: Number(
        db.get("SELECT COUNT(*) AS c FROM auth_session WHERE status = 'active'")?.c ?? 0,
      ),
      auditCount: Number(db.get('SELECT COUNT(*) AS c FROM auth_audit')?.c ?? 0),
      challengeCount: Number(db.get('SELECT COUNT(*) AS c FROM auth_challenge')?.c ?? 0),
    };
  }

  async function backupTo(targetPath) {
    return db.backupTo(targetPath);
  }

  return Object.freeze({
    dbSchemaVersion: AUTH_DB_SCHEMA_VERSION,
    policyVersion: AUTH_POLICY_VERSION,

    createChallenge, consumeChallenge, purgeExpiredChallenges,
    addCredential, getCredential, listCredentials, updateCounter, revokeCredential, renameCredential,
    createSession, validateSession, revokeSession, listSessions,
    recordFailure, checkRateLimit, clearRateLimit,
    getRootEnrollmentState, markRootEnrolled,
    audit, listAudit,
    getState, setState,
    checkIntegrity, backupTo,

    /** 仅供测试：清空所有表。 */
    __resetForTests() {
      db.exec('DELETE FROM auth_session');
      db.exec('DELETE FROM auth_challenge');
      db.exec('DELETE FROM auth_credential');
      db.exec('DELETE FROM auth_audit');
      db.exec('DELETE FROM auth_state');
      db.exec('DELETE FROM auth_rate_limit');
    },
    close() { db.close(); },
  });
}

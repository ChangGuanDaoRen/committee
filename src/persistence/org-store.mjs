// Org Store（POC-01，POC-01.1 加固）。
//
// 目标：证明「组织数据能可靠保存、更新、恢复、重建」，不实现完整组织系统。
//
// 核心不变量：
// 1. 事件只追加：应用层没有 UPDATE/DELETE 路径；数据库层另有触发器阻断。
//    边界：这挡不住「拥有数据库文件写权限的人直接改字节」，文档已如实写明。
// 2. 一致性：事件与 Projection 在同一事务提交。
// 3. 幂等：以「请求指纹」判定，覆盖 streamId / eventType / payload / actorRef。
//    指纹相同 → 幂等成功；指纹不同 → 冲突。系统生成的时间不参与指纹。
// 4. 并发：expectedRevision 过期即拒绝；BEGIN IMMEDIATE + 唯一约束兜底。
// 5. Projection 可丢弃重建：只读事件就能得到同一状态。
// 6. 单流：POC-01/POC-02 只使用 STREAM_ID='org' 一个全局流。
//
// 本轮不做：Root 认证、真实组织、跨节点协调、分布式锁、领域规则校验。

import crypto from 'node:crypto';
import { openDatabase, DatabaseError } from './database-adapter.mjs';
import { canonicalJson as canonicalJsonStrict, CanonicalJsonError } from './canonical-json.mjs';
import {
  CORE_SCHEMA_SQL,
  TRIGGERS_SQL,
  MIGRATIONS,
  DB_SCHEMA_VERSION,
  EVENT_SCHEMA_VERSION,
  EVENT_TYPES,
  STREAM_ID,
} from './schema.mjs';

export { CanonicalJsonError };

/** 领域层错误，与底层数据库错误区分开。 */
export class OrgStoreError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = 'OrgStoreError';
    this.code = code;
    Object.assign(this, details);
  }
}

function nowIso() {
  return new Date().toISOString();
}

/** 规范 JSON 序列化（严格版，见 canonical-json.mjs）。 */
export function canonicalJson(value) {
  return canonicalJsonStrict(value);
}

/** payload 哈希：只覆盖 payload，用于投影与审计比对。 */
export function hashPayload(payload) {
  return crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

/**
 * 请求指纹：决定「两次提交是不是同一件事」的全部语义字段。
 *
 * 刻意排除：
 * - occurredAt：调用方提供的时间戳。重试时调用方通常重算，若纳入指纹会让重试变成冲突。
 * - recordedAt：系统落库时间，天然每次都不同。
 * - eventId / idempotencyKey：它们是「这次请求的标识」，不是「请求内容」；
 *   比较时按标识找到候选事件，再用指纹判断内容是否一致。
 *
 * 必须包含 streamId：不同流里的同名事件是两件事。
 * 必须包含 actorRef：不同主体做的事不是同一件事。
 */
export function requestFingerprint({ streamId, eventType, payload, actorRef }) {
  return crypto.createHash('sha256').update(canonicalJson({
    streamId,
    eventType,
    actorRef,
    payload,
  }), 'utf8').digest('hex');
}

/** 生成事件 id（测试可注入固定值）。 */
export function newEventId() {
  return `evt-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 打开一个 Org Store。
 *
 * @param {object} options
 * @param {string} options.file 数据库文件路径或 ':memory:'
 * @param {number} [options.busyTimeoutMs]
 * @param {boolean} [options.wal]
 * @param {boolean} [options.allowUnsafeRawAccess=false] 仅供测试辅助模块使用
 */
export function openOrgStore({
  file, busyTimeoutMs = 5000, wal = true, allowUnsafeRawAccess = false,
} = {}) {
  if (typeof file !== 'string' || file === '') {
    throw new OrgStoreError('ORG_INVALID_INPUT', 'file 必填');
  }

  const db = openDatabase(file, { busyTimeoutMs, wal });

  try {
    initializeSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }

  /** 内部实现：持有 db。绝不通过 store 对外暴露。 */
  const impl = {
    appendEvent(input) { return appendEvent(db, input); },
    readEvents(streamId, options) { return readEvents(db, streamId, options); },
    readAllEvents() { return readAllEvents(db); },
    currentRevision(streamId) { return currentRevision(db, streamId); },
    readProjection() { return readProjection(db); },
    rebuildProjection() { return rebuildProjection(db); },
    checkIntegrity(options) { return checkIntegrity(db, options); },
    verifyProjectionConsistency() { return verifyProjectionConsistency(db); },
    backupTo(target) { return db.backupTo(target); },
  };

  const store = {
    file,
    streamId: STREAM_ID,
    dbSchemaVersion: DB_SCHEMA_VERSION,
    eventSchemaVersion: EVENT_SCHEMA_VERSION,

    close() { db.close(); },

    /** 追加一个事件并同步更新 Projection。 */
    appendEvent(input) { return impl.appendEvent(input); },

    /** 读取事件（按 revision 升序）。只允许 STREAM_ID。 */
    readEvents(streamId = STREAM_ID, options) { return impl.readEvents(streamId, options); },

    /** 全量读取事件。 */
    readAllEvents() { return impl.readAllEvents(); },

    /** 某流当前版本。只允许 STREAM_ID。 */
    currentRevision(streamId = STREAM_ID) { return impl.currentRevision(streamId); },

    /** 读取投影后的当前状态。 */
    readProjection() { return impl.readProjection(); },

    /** 丢弃并重建投影。 */
    rebuildProjection() { return impl.rebuildProjection(); },

    /** 完整性检查。ok=false 时调用方必须停下，不得清库。 */
    checkIntegrity(options) { return impl.checkIntegrity(options); },

    /** 一致性自检：投影是否与事件重放结果一致（不改数据）。 */
    verifyProjectionConsistency() { return impl.verifyProjectionConsistency(); },

    /** 备份到目标文件。 */
    async backupTo(target) { return impl.backupTo(target); },
  };

  // 测试辅助：显式传入 allowUnsafeRawAccess 才能拿到原始连接。
  // 正常使用路径（openOrgStore({file})）永远拿不到。
  if (allowUnsafeRawAccess) {
    Object.defineProperty(store, '__rawDatabaseForTests', {
      value: db,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }

  return store;
}

/** 打开一个已存在的 Org Store 数据库做只读检查（备份校验用）。 */
export function inspectOrgStore(file) {
  const db = openDatabase(file, { readOnly: true });
  try {
    const version = db.getUserVersion();
    return {
      dbSchemaVersion: version,
      integrity: db.integrityCheck(),
      foreignKeys: db.foreignKeyCheck(),
      eventCount: db.get('SELECT count(*) AS c FROM org_event').c,
      streamCount: db.get('SELECT count(*) AS c FROM org_stream').c,
      principalCount: db.get('SELECT count(*) AS c FROM org_projection_principal').c,
      committeeCount: db.get('SELECT count(*) AS c FROM org_projection_committee').c,
      membershipCount: db.get('SELECT count(*) AS c FROM org_projection_membership').c,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Schema 初始化与迁移
// ---------------------------------------------------------------------------

/**
 * 建表并迁移到 DB_SCHEMA_VERSION。
 *
 * 关键点：不用「CREATE TABLE IF NOT EXISTS 静默兼容」来假装迁移。
 * 打开时读 PRAGMA user_version，比当前版本低就走显式迁移，比当前版本高就拒绝打开
 * （说明这个库是更新版本的程序写的，旧程序不该碰）。
 */
function initializeSchema(db) {
  const hasAnyTable = db.get(
    "SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name LIKE 'org_%'",
  ).c > 0;
  const storedVersion = db.getUserVersion();

  // 全新库
  if (!hasAnyTable) {
    db.transaction(() => {
      db.exec(CORE_SCHEMA_SQL);
      db.exec(TRIGGERS_SQL);
      db.setUserVersion(DB_SCHEMA_VERSION);
    });
    return;
  }

  // 老库：POC-01 版本没写 user_version（=0），但表已存在
  const effective = storedVersion === 0 ? 1 : storedVersion;

  if (effective > DB_SCHEMA_VERSION) {
    throw new OrgStoreError(
      'ORG_DB_SCHEMA_TOO_NEW',
      `数据库结构版本 ${effective} 高于本程序支持的 ${DB_SCHEMA_VERSION}，拒绝打开以免写坏`,
      { storedVersion: effective, supportedVersion: DB_SCHEMA_VERSION },
    );
  }

  if (effective < DB_SCHEMA_VERSION) {
    migrate(db, effective);
  }

  // 迁移后补齐触发器（幂等）与版本标记
  db.transaction(() => {
    db.exec(TRIGGERS_SQL);
    db.setUserVersion(DB_SCHEMA_VERSION);
  });
}

function migrate(db, fromVersion) {
  let current = fromVersion;
  for (const step of MIGRATIONS) {
    if (step.from !== current) continue;
    db.transaction(() => {
      for (const statement of step.statements) db.exec(statement);
      db.setUserVersion(step.to);
    });
    current = step.to;
  }
  if (current !== DB_SCHEMA_VERSION) {
    throw new OrgStoreError(
      'ORG_DB_MIGRATION_INCOMPLETE',
      `迁移停在版本 ${current}，目标 ${DB_SCHEMA_VERSION}`,
      { current, target: DB_SCHEMA_VERSION },
    );
  }
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

function assertStreamId(streamId) {
  if (streamId !== STREAM_ID) {
    throw new OrgStoreError(
      'ORG_UNKNOWN_STREAM',
      `POC-01/POC-02 只支持单一事件流 ${STREAM_ID}，收到 ${String(streamId)}`,
      { streamId },
    );
  }
}

function appendEvent(db, input) {
  if (!input || typeof input !== 'object') {
    throw new OrgStoreError('ORG_INVALID_INPUT', 'appendEvent 需要事件对象');
  }
  const {
    streamId = STREAM_ID,
    eventType,
    payload,
    actorRef = 'system:test',
    eventId = newEventId(),
    idempotencyKey = null,
    expectedRevision = null,
    occurredAt = null,
  } = input;

  assertStreamId(streamId);

  if (!EVENT_TYPES.includes(eventType)) {
    throw new OrgStoreError('ORG_UNKNOWN_EVENT_TYPE', `未知事件类型：${String(eventType)}`, { eventType });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new OrgStoreError('ORG_INVALID_INPUT', 'payload 必须是对象');
  }
  if (typeof actorRef !== 'string' || actorRef === '') {
    throw new OrgStoreError('ORG_INVALID_INPUT', 'actorRef 必须是非空字符串');
  }
  if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || idempotencyKey === '')) {
    throw new OrgStoreError('ORG_INVALID_INPUT', 'idempotencyKey 必须是非空字符串或 null');
  }
  if (expectedRevision !== null && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    throw new OrgStoreError('ORG_INVALID_INPUT', 'expectedRevision 必须是非负整数或 null');
  }
  if (occurredAt !== null && typeof occurredAt !== 'string') {
    throw new OrgStoreError('ORG_INVALID_INPUT', 'occurredAt 必须是 ISO 字符串或 null');
  }

  let payloadJson;
  let payloadHash;
  let fingerprint;
  try {
    payloadJson = canonicalJson(payload);
    payloadHash = hashPayload(payload);
    fingerprint = requestFingerprint({ streamId, eventType, payload, actorRef });
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      throw new OrgStoreError('ORG_INVALID_PAYLOAD', `payload 不是合法 JSON 数据：${error.message}`, { cause: error });
    }
    throw error;
  }

  return db.transaction(() => {
    // 1) 同 eventId：按请求指纹判断是否为同一件事。
    const byEventId = db.get('SELECT * FROM org_event WHERE event_id = ?', eventId);
    if (byEventId) {
      if (!sameRequest(byEventId, fingerprint, payloadHash)) {
        throw new OrgStoreError(
          'ORG_EVENT_ID_CONFLICT',
          `eventId ${eventId} 已存在但请求语义不同`,
          { eventId },
        );
      }
      return { event: toEvent(byEventId), duplicate: true };
    }

    // 2) 同幂等键：同样按请求指纹判断。
    if (idempotencyKey !== null) {
      const byKey = db.get('SELECT * FROM org_event WHERE idempotency_key = ?', idempotencyKey);
      if (byKey) {
        if (!sameRequest(byKey, fingerprint, payloadHash)) {
          throw new OrgStoreError(
            'ORG_IDEMPOTENCY_CONFLICT',
            `幂等键 ${idempotencyKey} 已用于不同请求`,
            { idempotencyKey },
          );
        }
        return { event: toEvent(byKey), duplicate: true };
      }
    }

    // 3) 版本校验。
    const stream = db.get('SELECT current_revision FROM org_stream WHERE stream_id = ?', streamId);
    const currentRev = stream ? stream.current_revision : 0;
    if (expectedRevision !== null && expectedRevision !== currentRev) {
      throw new OrgStoreError(
        'ORG_REVISION_CONFLICT',
        `流 ${streamId} 期望版本 ${expectedRevision}，实际 ${currentRev}`,
        { streamId, expectedRevision, currentRevision: currentRev },
      );
    }

    const nextRevision = currentRev + 1;
    const recordedAt = nowIso();
    const effectiveOccurredAt = occurredAt ?? recordedAt;

    db.run(
      `INSERT INTO org_event (
         event_id, stream_id, stream_revision, event_type, schema_version,
         occurred_at, recorded_at, actor_ref, idempotency_key, payload_json, payload_hash, request_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      eventId, streamId, nextRevision, eventType, EVENT_SCHEMA_VERSION,
      effectiveOccurredAt, recordedAt, actorRef, idempotencyKey, payloadJson, payloadHash, fingerprint,
    );

    if (stream) {
      db.run(
        'UPDATE org_stream SET current_revision = ?, updated_at = ? WHERE stream_id = ?',
        nextRevision, recordedAt, streamId,
      );
    } else {
      db.run(
        'INSERT INTO org_stream (stream_id, current_revision, updated_at) VALUES (?, ?, ?)',
        streamId, nextRevision, recordedAt,
      );
    }

    const event = {
      eventId,
      streamId,
      streamRevision: nextRevision,
      eventType,
      schemaVersion: EVENT_SCHEMA_VERSION,
      occurredAt: effectiveOccurredAt,
      recordedAt,
      actorRef,
      idempotencyKey,
      payload,
      payloadHash,
    };
    applyEventToProjection(db, event);
    return { event, duplicate: false };
  });
}

/**
 * 判断已存在的事件与本次请求是否「同一件事」。
 *
 * 优先比 request_hash（POC-01.1 起写入的完整指纹）。
 * 老库迁移来的行 request_hash 是 'legacy:<payloadHash>'，
 * 不会等于新请求的指纹，因此走「不同 → 冲突」，不会把旧数据误判为幂等成功。
 */
function sameRequest(row, fingerprint, payloadHash) {
  if (typeof row.request_hash === 'string' && row.request_hash !== '' && !row.request_hash.startsWith('legacy:')) {
    return row.request_hash === fingerprint;
  }
  // 兼容：没有指纹的历史行，只能退化为比较 payload 哈希。
  return row.payload_hash === payloadHash;
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

function readEvents(db, streamId = STREAM_ID, { fromRevision = 1, limit = null } = {}) {
  assertStreamId(streamId);
  const rows = limit === null
    ? db.all(
      'SELECT * FROM org_event WHERE stream_id = ? AND stream_revision >= ? ORDER BY stream_revision ASC',
      streamId, fromRevision,
    )
    : db.all(
      'SELECT * FROM org_event WHERE stream_id = ? AND stream_revision >= ? ORDER BY stream_revision ASC LIMIT ?',
      streamId, fromRevision, limit,
    );
  return rows.map(toEvent);
}

function readAllEvents(db) {
  return db.all('SELECT * FROM org_event ORDER BY stream_id ASC, stream_revision ASC').map(toEvent);
}

function currentRevision(db, streamId = STREAM_ID) {
  assertStreamId(streamId);
  const row = db.get('SELECT current_revision FROM org_stream WHERE stream_id = ?', streamId);
  return row ? row.current_revision : 0;
}

function readProjection(db) {
  return {
    principals: db.all('SELECT * FROM org_projection_principal ORDER BY principal_id ASC'),
    committees: db.all('SELECT * FROM org_projection_committee ORDER BY committee_id ASC'),
    memberships: db.all('SELECT * FROM org_projection_membership ORDER BY membership_id ASC'),
  };
}

function rebuildProjection(db) {
  return db.transaction(() => {
    db.exec('DELETE FROM org_projection_membership');
    db.exec('DELETE FROM org_projection_committee');
    db.exec('DELETE FROM org_projection_principal');
    db.exec('DELETE FROM org_projection_state');

    const events = db.all('SELECT * FROM org_event ORDER BY stream_id ASC, stream_revision ASC').map(toEvent);
    for (const event of events) applyEventToProjection(db, event);

    db.run(
      `INSERT OR REPLACE INTO org_projection_state
       (projection_name, last_event_id, last_recorded_at, rebuilt_at) VALUES (?, ?, ?, ?)`,
      STREAM_ID, events.length > 0 ? events[events.length - 1].eventId : null,
      events.length > 0 ? events[events.length - 1].recordedAt : null, nowIso(),
    );
    return { applied: events.length };
  });
}

function checkIntegrity(db, { quick = false } = {}) {
  const integrity = db.integrityCheck({ quick });
  const foreignKeys = db.foreignKeyCheck();
  return { ok: integrity.ok && foreignKeys.length === 0, integrity, foreignKeys };
}

function verifyProjectionConsistency(db) {
  const actual = readProjection(db);
  const events = readAllEvents(db);
  const memory = createProjectionBuffer();
  for (const event of events) applyEventToBuffer(memory, event);
  const expected = {
    principals: [...memory.principals.values()].sort((a, b) => a.principal_id.localeCompare(b.principal_id)),
    committees: [...memory.committees.values()].sort((a, b) => a.committee_id.localeCompare(b.committee_id)),
    memberships: [...memory.memberships.values()].sort((a, b) => a.membership_id.localeCompare(b.membership_id)),
  };
  return { ok: canonicalJson(actual) === canonicalJson(expected), actual, expected };
}

// ---------------------------------------------------------------------------
// 投影
// ---------------------------------------------------------------------------

function toEvent(row) {
  return {
    eventId: row.event_id,
    streamId: row.stream_id,
    streamRevision: row.stream_revision,
    eventType: row.event_type,
    schemaVersion: row.schema_version,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    actorRef: row.actor_ref,
    idempotencyKey: row.idempotency_key,
    payload: JSON.parse(row.payload_json),
    payloadHash: row.payload_hash,
  };
}

function createProjectionBuffer() {
  return { principals: new Map(), committees: new Map(), memberships: new Map() };
}

/** 投影规则：事件 → 当前状态。非法事件抛错，绝不静默跳过。 */
function applyEventToBuffer(buffer, event) {
  const p = event.payload ?? {};
  switch (event.eventType) {
    case 'PrincipalRegistered': {
      if (typeof p.principalId !== 'string' || p.principalId === '') {
        throw new OrgStoreError('ORG_INVALID_PAYLOAD', 'PrincipalRegistered 缺少 principalId', { eventId: event.eventId });
      }
      buffer.principals.set(p.principalId, {
        principal_id: p.principalId,
        display_name: String(p.displayName ?? p.principalId),
        kind: String(p.kind ?? 'agent'),
        created_at: event.recordedAt,
      });
      return;
    }
    case 'CommitteeCreated': {
      if (typeof p.committeeId !== 'string' || p.committeeId === '') {
        throw new OrgStoreError('ORG_INVALID_PAYLOAD', 'CommitteeCreated 缺少 committeeId', { eventId: event.eventId });
      }
      buffer.committees.set(p.committeeId, {
        committee_id: p.committeeId,
        name: String(p.name ?? p.committeeId),
        parent_id: p.parentId ?? null,
        created_at: event.recordedAt,
      });
      return;
    }
    case 'MembershipGranted': {
      if (typeof p.membershipId !== 'string' || p.membershipId === '') {
        throw new OrgStoreError('ORG_INVALID_PAYLOAD', 'MembershipGranted 缺少 membershipId', { eventId: event.eventId });
      }
      buffer.memberships.set(p.membershipId, {
        membership_id: p.membershipId,
        principal_id: String(p.principalId),
        committee_id: String(p.committeeId),
        role: String(p.role ?? 'member'),
        granted_at: event.recordedAt,
        revoked_at: null,
      });
      return;
    }
    default:
      throw new OrgStoreError('ORG_UNKNOWN_EVENT_TYPE', `投影不认识事件类型：${event.eventType}`);
  }
}

/** 把事件应用到 SQLite 投影表（事务内调用）。 */
function applyEventToProjection(db, event) {
  const buffer = createProjectionBuffer();
  applyEventToBuffer(buffer, event);

  for (const row of buffer.principals.values()) {
    db.run(
      `INSERT INTO org_projection_principal (principal_id, display_name, kind, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(principal_id) DO UPDATE SET display_name = excluded.display_name, kind = excluded.kind`,
      row.principal_id, row.display_name, row.kind, row.created_at,
    );
  }
  for (const row of buffer.committees.values()) {
    db.run(
      `INSERT INTO org_projection_committee (committee_id, name, parent_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(committee_id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id`,
      row.committee_id, row.name, row.parent_id, row.created_at,
    );
  }
  for (const row of buffer.memberships.values()) {
    db.run(
      `INSERT INTO org_projection_membership (membership_id, principal_id, committee_id, role, granted_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(membership_id) DO UPDATE SET role = excluded.role, revoked_at = excluded.revoked_at`,
      row.membership_id, row.principal_id, row.committee_id, row.role, row.granted_at, row.revoked_at,
    );
  }

  db.run(
    `INSERT INTO org_projection_state (projection_name, last_event_id, last_recorded_at, rebuilt_at)
     VALUES (?, ?, ?, NULL)
     ON CONFLICT(projection_name) DO UPDATE SET
       last_event_id = excluded.last_event_id, last_recorded_at = excluded.last_recorded_at`,
    STREAM_ID, event.eventId, event.recordedAt,
  );
}

export { DatabaseError };

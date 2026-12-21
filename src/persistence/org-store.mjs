// Org Store 原型（POC-01）。
//
// 目标：证明「组织数据能可靠保存、更新、恢复、重建」，不实现完整组织系统。
//
// 核心不变量：
// 1. 事件只追加：org_event 上没有 UPDATE / DELETE 路径。
// 2. 一致性：事件与 Projection 在同一事务提交，不存在「事件写了投影没写」。
// 3. 幂等：同 eventId 或同 idempotencyKey 重复提交不产生新事实；
//    内容不同则报冲突，不静默接受。
// 4. 并发：expectedRevision 过期即拒绝；SQLite BEGIN IMMEDIATE + 唯一约束兜底。
// 5. Projection 可丢弃重建：只读事件就能得到同一状态。
//
// 本轮不做：Root 认证、真实组织、跨节点协调、分布式锁、领域规则校验。

import crypto from 'node:crypto';
import { openDatabase, DatabaseError } from './database-adapter.mjs';
import { SCHEMA_SQL, SCHEMA_VERSION, EVENT_TYPES } from './schema.mjs';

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

/** 稳定的 JSON 序列化：键排序，保证同一 payload 得到同一哈希。 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function hashPayload(payload) {
  return crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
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
 */
export function openOrgStore({ file, busyTimeoutMs = 5000, wal = true } = {}) {
  const db = openDatabase(file, { busyTimeoutMs, wal });
  db.exec(SCHEMA_SQL);

  const store = {
    db,
    file,

    close() { db.close(); },

    /**
     * 追加一个事件并同步更新 Projection。
     *
     * @param {object} input
     * @param {string} input.streamId 流 id（本轮用 'org' 单流，或按实体分流）
     * @param {string} input.eventType 必须是 EVENT_TYPES 之一
     * @param {object} input.payload 事件负载
     * @param {string} [input.actorRef] 操作者引用（测试用合成值）
     * @param {string} [input.eventId] 显式事件 id（幂等测试用）
     * @param {string} [input.idempotencyKey]
     * @param {number|null} [input.expectedRevision] 期望的流当前版本；null 表示不校验
     * @param {string} [input.occurredAt]
     * @returns {{event: object, duplicate: boolean}}
     */
    appendEvent(input) {
      if (!input || typeof input !== 'object') {
        throw new OrgStoreError('ORG_INVALID_INPUT', 'appendEvent 需要事件对象');
      }
      const {
        streamId,
        eventType,
        payload,
        actorRef = 'system:test',
        eventId = newEventId(),
        idempotencyKey = null,
        expectedRevision = null,
        occurredAt = nowIso(),
      } = input;

      if (typeof streamId !== 'string' || streamId === '') {
        throw new OrgStoreError('ORG_INVALID_INPUT', 'streamId 必填');
      }
      if (!EVENT_TYPES.includes(eventType)) {
        throw new OrgStoreError('ORG_UNKNOWN_EVENT_TYPE', `未知事件类型：${String(eventType)}`, { eventType });
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new OrgStoreError('ORG_INVALID_INPUT', 'payload 必须是对象');
      }
      if (expectedRevision !== null && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
        throw new OrgStoreError('ORG_INVALID_INPUT', 'expectedRevision 必须是非负整数或 null');
      }

      const payloadJson = canonicalJson(payload);
      const payloadHash = hashPayload(payload);

      return db.transaction(() => {
        // 1) 同 eventId 重复提交：内容一致则视为幂等成功，不一致则冲突。
        const byEventId = db.get('SELECT * FROM org_event WHERE event_id = ?', eventId);
        if (byEventId) {
          if (byEventId.payload_hash !== payloadHash || byEventId.event_type !== eventType) {
            throw new OrgStoreError('ORG_EVENT_ID_CONFLICT', `eventId ${eventId} 已存在但内容不同`, { eventId });
          }
          return { event: toEvent(byEventId), duplicate: true };
        }

        // 2) 同幂等键：内容一致幂等成功，不一致冲突。
        if (idempotencyKey !== null) {
          const byKey = db.get('SELECT * FROM org_event WHERE idempotency_key = ?', idempotencyKey);
          if (byKey) {
            if (byKey.payload_hash !== payloadHash || byKey.event_type !== eventType) {
              throw new OrgStoreError(
                'ORG_IDEMPOTENCY_CONFLICT',
                `幂等键 ${idempotencyKey} 已用于不同内容`,
                { idempotencyKey },
              );
            }
            return { event: toEvent(byKey), duplicate: true };
          }
        }

        // 3) 版本校验：expectedRevision 必须等于流当前版本。
        const stream = db.get('SELECT current_revision FROM org_stream WHERE stream_id = ?', streamId);
        const currentRevision = stream ? stream.current_revision : 0;
        if (expectedRevision !== null && expectedRevision !== currentRevision) {
          throw new OrgStoreError(
            'ORG_REVISION_CONFLICT',
            `流 ${streamId} 期望版本 ${expectedRevision}，实际 ${currentRevision}`,
            { streamId, expectedRevision, currentRevision },
          );
        }

        const nextRevision = currentRevision + 1;
        const recordedAt = nowIso();

        db.run(
          `INSERT INTO org_event (
             event_id, stream_id, stream_revision, event_type, schema_version,
             occurred_at, recorded_at, actor_ref, idempotency_key, payload_json, payload_hash
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          eventId, streamId, nextRevision, eventType, SCHEMA_VERSION,
          occurredAt, recordedAt, actorRef, idempotencyKey, payloadJson, payloadHash,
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
          schemaVersion: SCHEMA_VERSION,
          occurredAt,
          recordedAt,
          actorRef,
          idempotencyKey,
          payload,
          payloadHash,
        };
        applyEventToProjection(db, event);
        return { event, duplicate: false };
      });
    },

    /** 读取某流的事件（按 revision 升序）。 */
    readEvents(streamId, { fromRevision = 1, limit = null } = {}) {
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
    },

    /** 全量读取事件（重建投影、统计用）。 */
    readAllEvents() {
      return db.all('SELECT * FROM org_event ORDER BY stream_id ASC, stream_revision ASC').map(toEvent);
    },

    /** 某流当前版本。 */
    currentRevision(streamId) {
      const row = db.get('SELECT current_revision FROM org_stream WHERE stream_id = ?', streamId);
      return row ? row.current_revision : 0;
    },

    /** 读取投影后的当前状态。 */
    readProjection() {
      return {
        principals: db.all('SELECT * FROM org_projection_principal ORDER BY principal_id ASC'),
        committees: db.all('SELECT * FROM org_projection_committee ORDER BY committee_id ASC'),
        memberships: db.all('SELECT * FROM org_projection_membership ORDER BY membership_id ASC'),
      };
    },

    /**
     * 丢弃并重建投影：只读事件，不读旧投影。
     * 这是 POC-01 的核心证明：Projection 不是事实源。
     */
    rebuildProjection() {
      return db.transaction(() => {
        db.exec('DELETE FROM org_projection_membership');
        db.exec('DELETE FROM org_projection_committee');
        db.exec('DELETE FROM org_projection_principal');
        db.exec('DELETE FROM org_projection_state');

        const events = db.all('SELECT * FROM org_event ORDER BY stream_id ASC, stream_revision ASC').map(toEvent);
        for (const event of events) applyEventToProjection(db, event);

        db.run(
          'INSERT OR REPLACE INTO org_projection_state (projection_name, last_event_id, last_recorded_at, rebuilt_at) VALUES (?, ?, ?, ?)',
          'org', events.length > 0 ? events[events.length - 1].eventId : null,
          events.length > 0 ? events[events.length - 1].recordedAt : null, nowIso(),
        );
        return { applied: events.length };
      });
    },

    /** 完整性检查。ok=false 时调用方必须停下，不得清库。 */
    checkIntegrity({ quick = false } = {}) {
      const integrity = db.integrityCheck({ quick });
      const foreignKeys = db.foreignKeyCheck();
      return { ok: integrity.ok && foreignKeys.length === 0, integrity, foreignKeys };
    },

    /** 一致性自检：投影是否与事件重放结果一致（不改数据）。 */
    verifyProjectionConsistency() {
      const before = store.readProjection();
      const events = store.readAllEvents();
      const expected = { principals: [], committees: [], memberships: [] };
      const memory = createProjectionBuffer();
      for (const event of events) applyEventToBuffer(memory, event);
      expected.principals = [...memory.principals.values()].sort((a, b) => a.principal_id.localeCompare(b.principal_id));
      expected.committees = [...memory.committees.values()].sort((a, b) => a.committee_id.localeCompare(b.committee_id));
      expected.memberships = [...memory.memberships.values()].sort((a, b) => a.membership_id.localeCompare(b.membership_id));
      const same = canonicalJson(before) === canonicalJson(expected);
      return { ok: same, actual: before, expected };
    },

    /** 备份到目标文件。 */
    async backupTo(target) {
      return db.backupTo(target);
    },
  };

  return store;
}

/** 打开一个已存在的 Org Store 数据库做只读检查（备份校验用）。 */
export function inspectOrgStore(file) {
  const db = openDatabase(file, { readOnly: true });
  try {
    return {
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
     VALUES ('org', ?, ?, NULL)
     ON CONFLICT(projection_name) DO UPDATE SET last_event_id = excluded.last_event_id, last_recorded_at = excluded.last_recorded_at`,
    event.eventId, event.recordedAt,
  );
}

export { DatabaseError };

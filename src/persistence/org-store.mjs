// Org Store（POC-02）。
//
// 职责边界：
// - 本文件只管「事件怎么可靠地写进去、怎么读出来、投影怎么重建」。
// - 组织规则（环检测、级联撤销、唯一性语义）在 src/domain/ 里。
// - 本文件不做业务判断，只做结构校验与存储保证。
//
// 核心不变量：
// 1. 事件只追加：应用层无 UPDATE/DELETE，数据库层有触发器。
// 2. 一致性：事件与投影在同一事务提交。
// 3. 幂等：请求指纹覆盖 streamId / eventType / payload / actorRef，时间戳不参与。
// 4. 并发：expectedRevision + BEGIN IMMEDIATE + 唯一约束。
// 5. 投影可丢弃重建。
// 6. 单流：只接受 STREAM_ID='org'。
// 7. 批量原子：appendEvents 要么全成功，要么全回滚。

import crypto from 'node:crypto';
import { openDatabase, DatabaseError } from './database-adapter.mjs';
import { canonicalJson as canonicalJsonStrict, CanonicalJsonError } from './canonical-json.mjs';
import {
  CORE_SCHEMA_SQL,
  TRIGGERS_SQL,
  DB_SCHEMA_VERSION,
  EVENT_SCHEMA_VERSION,
  EVENT_TYPES,
  STREAM_ID,
} from './schema.mjs';
import { runMigrations } from './migrations.mjs';
import { domainError, ORG_ERROR } from '../domain/errors.mjs';
import { validatePayload } from '../domain/events.mjs';
import { applyEventToDb, applyEventToMemory, createMemoryProjection, memoryProjectionToRows } from '../domain/event-projector.mjs';

export { CanonicalJsonError };

function nowIso() {
  return new Date().toISOString();
}

export function canonicalJson(value) {
  return canonicalJsonStrict(value);
}

/** payload 哈希：只覆盖 payload。 */
export function hashPayload(payload) {
  return crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

/**
 * 请求指纹：决定「两次提交是不是同一件事」。
 * 排除 occurredAt / recordedAt（时间不稳定）与 eventId / idempotencyKey（那是标识不是内容）。
 */
export function requestFingerprint({ streamId, eventType, payload, actorRef }) {
  return crypto.createHash('sha256').update(canonicalJson({
    streamId, eventType, actorRef, payload,
  }), 'utf8').digest('hex');
}

export function newEventId() {
  return `evt-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 打开一个 Org Store。
 *
 * @param {object} options
 * @param {string} options.file
 * @param {number} [options.busyTimeoutMs]
 * @param {boolean} [options.wal]
 * @param {boolean} [options.allowUnsafeRawAccess] 仅供测试辅助模块
 * @param {function} [options.onEvent] 投影钩子：每应用一条事件调用一次（重建时复用）
 */
export function openOrgStore({
  file, busyTimeoutMs = 5000, wal = true, allowUnsafeRawAccess = false,
} = {}) {
  if (typeof file !== 'string' || file === '') {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'file 必填');
  }

  const db = openDatabase(file, { busyTimeoutMs, wal });
  try {
    initializeSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const store = {
    file,
    streamId: STREAM_ID,
    dbSchemaVersion: DB_SCHEMA_VERSION,
    eventSchemaVersion: EVENT_SCHEMA_VERSION,

    close() { db.close(); },

    /** 追加单条事件。内部走批量实现，保证两条路径语义一致。 */
    appendEvent(input) {
      const result = appendEvents(db, [input]);
      return { event: result.events[0], duplicate: result.duplicates[0] };
    },

    /**
     * 原子追加多条事件。
     * 整批在同一事务内：任意一条失败，整批回滚，不留半截。
     */
    appendEvents(inputs) {
      return appendEvents(db, inputs);
    },

    readEvents(streamId = STREAM_ID, options) { return readEvents(db, streamId, options); },
    readAllEvents() { return readAllEvents(db); },
    currentRevision(streamId = STREAM_ID) { return currentRevision(db, streamId); },
    readProjection() { return readProjection(db); },

    /**
     * 原子一致性快照（POC-03 修复）。
     *
     * 所有投影与 revision 在同一个 SQLite 读事务内读取。
     * 为什么必须如此：领域服务需要「用这份状态判断，并用同一个版本提交」。
     * 若分开读（先 readProjection 再 currentRevision），中间有别人提交时，
     * 就会拿旧快照的判断结果配新 revision 提交，版本校验形同虚设。
     *
     * 注意：SQLite 的读事务在 WAL 下看到的是事务开始那一刻的一致视图，
     * 因此这里读到的 revision 与投影必然同属一个版本。
     */
    readSnapshot() {
      return db.transaction(() => {
        const p = readProjection(db);
        const row = db.get('SELECT current_revision FROM org_stream WHERE stream_id = ?', STREAM_ID);
        return {
          revision: row ? row.current_revision : 0,
          principals: p.principals,
          committees: p.committees,
          memberships: p.memberships,
          roleDefinitions: p.roleDefinitions,
          roleAssignments: p.roleAssignments,
          mandates: p.mandates,
          delegations: p.delegations,
          // POC-05 治理投影：与 revision 同一读事务，保证一致快照
          meetings: p.meetings,
          attendances: p.attendances,
          proposals: p.proposals,
          votes: p.votes,
          ballots: p.ballots,
          decisions: p.decisions,
          minutes: p.minutes,
          agendas: p.agendas,
          agendaItems: p.agendaItems,
          resolutions: p.resolutions,
        };
      }, { immediate: false });
    },
    rebuildProjection() { return rebuildProjection(db); },
    checkIntegrity(options) { return checkIntegrity(db, options); },
    verifyProjectionConsistency() { return verifyProjectionConsistency(db); },
    async backupTo(target) { return db.backupTo(target); },

    /** 只读快照（已废弃：用 readSnapshot() 保证 revision 与投影同版本）。 */
    snapshot() {
      const p = readProjection(db);
      return {
        principals: p.principals,
        committees: p.committees,
        memberships: p.memberships,
        roleDefinitions: p.roleDefinitions,
        roleAssignments: p.roleAssignments,
        mandates: p.mandates,
        delegations: p.delegations,
      };
    },
  };

  if (allowUnsafeRawAccess) {
    Object.defineProperty(store, '__rawDatabaseForTests', {
      value: db, enumerable: false, configurable: false, writable: false,
    });
  }

  return store;
}

/** 只读检查（备份校验用）。 */
export function inspectOrgStore(file) {
  const db = openDatabase(file, { readOnly: true });
  try {
    return {
      dbSchemaVersion: db.getUserVersion(),
      integrity: db.integrityCheck(),
      foreignKeys: db.foreignKeyCheck(),
      eventCount: db.get('SELECT count(*) AS c FROM org_event').c,
      streamCount: db.get('SELECT count(*) AS c FROM org_stream').c,
      principalCount: db.get('SELECT count(*) AS c FROM org_projection_principal').c,
      committeeCount: db.get('SELECT count(*) AS c FROM org_projection_committee').c,
      membershipCount: db.get('SELECT count(*) AS c FROM org_projection_membership').c,
      roleDefinitionCount: tableExists(db, 'org_projection_role_definition')
        ? db.get('SELECT count(*) AS c FROM org_projection_role_definition').c : 0,
      roleAssignmentCount: tableExists(db, 'org_projection_role_assignment')
        ? db.get('SELECT count(*) AS c FROM org_projection_role_assignment').c : 0,
      mandateCount: tableExists(db, 'org_projection_mandate')
        ? db.get('SELECT count(*) AS c FROM org_projection_mandate').c : 0,
      delegationCount: tableExists(db, 'org_projection_delegation')
        ? db.get('SELECT count(*) AS c FROM org_projection_delegation').c : 0,
    };
  } finally {
    db.close();
  }
}

function tableExists(db, name) {
  return db.get("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name = ?", name).c > 0;
}

// ---------------------------------------------------------------------------
// Schema 初始化与迁移
// ---------------------------------------------------------------------------

function initializeSchema(db) {
  const hasAnyTable = db.get(
    "SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name LIKE 'org_%'",
  ).c > 0;
  const storedVersion = db.getUserVersion();

  if (!hasAnyTable) {
    db.transaction(() => {
      db.exec(CORE_SCHEMA_SQL);
      db.exec(TRIGGERS_SQL);
      db.setUserVersion(DB_SCHEMA_VERSION);
    });
    return;
  }

  // POC-01 老库没写 user_version（=0），但表已存在
  const effective = storedVersion === 0 ? 1 : storedVersion;

  if (effective > DB_SCHEMA_VERSION) {
    throw domainError(
      ORG_ERROR.DB_SCHEMA_TOO_NEW,
      `数据库结构版本 ${effective} 高于本程序支持的 ${DB_SCHEMA_VERSION}，拒绝打开以免写坏`,
      { storedVersion: effective, supportedVersion: DB_SCHEMA_VERSION },
    );
  }

  if (effective < DB_SCHEMA_VERSION) {
    runMigrations(db, effective, DB_SCHEMA_VERSION);
  }

  // 先补齐 v3 结构（幂等）与触发器，再重建投影。
  // 顺序不能反：重建需要五类投影表已经存在。
  db.transaction(() => {
    db.exec(CORE_SCHEMA_SQL);
    db.exec(TRIGGERS_SQL);
    db.setUserVersion(DB_SCHEMA_VERSION);
  });

  // 结构迁移后投影可能因表重建而与事件不一致（如 v2→v3 重建了 membership/principal/committee）。
  // 投影是派生数据，直接丢弃重建，不尝试修补——重建才是唯一可靠的对齐方式。
  if (effective < DB_SCHEMA_VERSION) {
    rebuildProjectionInternal(db);
  }
}

/** 内部重建（不依赖 store 对象，供初始化与公开 API 共用）。 */
function rebuildProjectionInternal(db) {
  return db.transaction(() => {
    db.exec('DELETE FROM org_projection_resolution');
    db.exec('DELETE FROM org_projection_agenda_item');
    db.exec('DELETE FROM org_projection_agenda');
    db.exec('DELETE FROM org_projection_delegation');
    db.exec('DELETE FROM org_projection_mandate');
    db.exec('DELETE FROM org_projection_role_assignment');
    db.exec('DELETE FROM org_projection_role_definition');
    db.exec('DELETE FROM org_projection_membership');
    db.exec('DELETE FROM org_projection_committee');
    db.exec('DELETE FROM org_projection_principal');
    db.exec('DELETE FROM org_projection_state');

    const events = readAllEvents(db);
    for (const event of events) applyEventToDb(db, event);

    db.run(
      `INSERT OR REPLACE INTO org_projection_state
       (projection_name, last_event_id, last_recorded_at, rebuilt_at) VALUES (?, ?, ?, ?)`,
      STREAM_ID,
      events.length > 0 ? events[events.length - 1].eventId : null,
      events.length > 0 ? events[events.length - 1].recordedAt : null,
      nowIso(),
    );
    return { applied: events.length };
  });
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

function assertStreamId(streamId) {
  if (streamId !== STREAM_ID) {
    throw domainError(
      ORG_ERROR.UNKNOWN_STREAM,
      `POC-01/POC-02 只支持单一事件流 ${STREAM_ID}，收到 ${String(streamId)}`,
      { streamId },
    );
  }
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object') {
    throw domainError(ORG_ERROR.INVALID_INPUT, '事件必须是对象');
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
    schemaVersion = EVENT_SCHEMA_VERSION,
  } = input;

  assertStreamId(streamId);

  if (!EVENT_TYPES.includes(eventType)) {
    throw domainError(ORG_ERROR.UNKNOWN_EVENT_TYPE, `未知事件类型：${String(eventType)}`, { eventType });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'payload 必须是对象');
  }
  if (typeof actorRef !== 'string' || actorRef === '') {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'actorRef 必须是非空字符串');
  }
  if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || idempotencyKey === '')) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'idempotencyKey 必须是非空字符串或 null');
  }
  if (expectedRevision !== null && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'expectedRevision 必须是非负整数或 null');
  }
  if (occurredAt !== null && typeof occurredAt !== 'string') {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'occurredAt 必须是 ISO 字符串或 null');
  }

  let payloadJson; let payloadHash; let fingerprint;
  try {
    payloadJson = canonicalJson(payload);
    payloadHash = hashPayload(payload);
    fingerprint = requestFingerprint({ streamId, eventType, payload, actorRef });
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      throw domainError(ORG_ERROR.INVALID_PAYLOAD, `payload 不是合法 JSON 数据：${error.message}`, { cause: error });
    }
    throw error;
  }

  // payload 结构校验：事件一旦落库就是历史事实，不合法的 payload
  // 必须在写入前拒绝，不能等到重建投影时才炸。
  // 按事件自身的 schemaVersion 校验：v1 允许 legacy role，v2 拒绝。
  const validatedPayload = validatePayload(eventType, payload, schemaVersion);

  return {
    streamId, eventType, payload: validatedPayload, actorRef, eventId, idempotencyKey,
    expectedRevision, occurredAt, schemaVersion, payloadJson, payloadHash, fingerprint,
  };
}

/**
 * 原子追加多条事件。
 *
 * 语义要点：
 * - 先整体校验（结构、指纹），再进事务；结构错误不进事务。
 * - 事务内逐条做幂等判定与版本分配，任一条抛错整批回滚。
 * - 整批共享一个 expectedRevision 基准：批内第一条按传入值校验，
 *   后续条按批内递增后的版本校验（内部一致，不需要调用方逐条算）。
 * - 返回 events 与 duplicates 两个等长数组，顺序与输入一致。
 */
function appendEvents(db, inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw domainError(ORG_ERROR.INVALID_INPUT, 'appendEvents 需要非空事件数组');
  }
  const normalized = inputs.map(normalizeInput);

  // 整批内 eventId / idempotencyKey 不得互相冲突（同一批里重复提交同一标识）
  const seenEventIds = new Set();
  const seenKeys = new Set();
  for (const item of normalized) {
    if (seenEventIds.has(item.eventId)) {
      throw domainError(ORG_ERROR.INVALID_INPUT, `批内 eventId 重复：${item.eventId}`, { eventId: item.eventId });
    }
    seenEventIds.add(item.eventId);
    if (item.idempotencyKey !== null) {
      if (seenKeys.has(item.idempotencyKey)) {
        throw domainError(
          ORG_ERROR.INVALID_INPUT,
          `批内 idempotencyKey 重复：${item.idempotencyKey}`,
          { idempotencyKey: item.idempotencyKey },
        );
      }
      seenKeys.add(item.idempotencyKey);
    }
  }

  // 整批只允许一个 expectedRevision 基准（取第一条显式给出的）
  const baseExpected = normalized[0].expectedRevision;

  return db.transaction(() => {
    const events = [];
    const duplicates = [];
    let revision = currentRevision(db);

    if (baseExpected !== null && baseExpected !== revision) {
      throw domainError(
        ORG_ERROR.REVISION_CONFLICT,
        `流 ${STREAM_ID} 期望版本 ${baseExpected}，实际 ${revision}`,
        { expectedRevision: baseExpected, currentRevision: revision },
      );
    }

    const recordedAt = nowIso();

    for (const item of normalized) {
      // 幂等：先按 eventId，再按幂等键
      const existing = db.get(
        'SELECT * FROM org_event WHERE event_id = ? OR (idempotency_key IS NOT NULL AND idempotency_key = ?) LIMIT 1',
        item.eventId, item.idempotencyKey,
      );
      if (existing) {
        if (!sameRequest(existing, item.fingerprint, item.payloadHash)) {
          const code = existing.event_id === item.eventId
            ? ORG_ERROR.EVENT_CONFLICT : ORG_ERROR.IDEMPOTENCY_CONFLICT;
          throw domainError(
            code,
            `标识已存在但请求语义不同（eventId=${item.eventId}）`,
            { eventId: item.eventId, idempotencyKey: item.idempotencyKey },
          );
        }
        events.push(toEvent(existing));
        duplicates.push(true);
        continue;
      }

      revision += 1;
      db.run(
        `INSERT INTO org_event (
           event_id, stream_id, stream_revision, event_type, schema_version,
           occurred_at, recorded_at, actor_ref, idempotency_key, payload_json, payload_hash, request_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        item.eventId, item.streamId, revision, item.eventType, item.schemaVersion,
        item.occurredAt ?? recordedAt, recordedAt, item.actorRef,
        item.idempotencyKey, item.payloadJson, item.payloadHash, item.fingerprint,
      );

      const event = {
        eventId: item.eventId,
        streamId: item.streamId,
        streamRevision: revision,
        eventType: item.eventType,
        schemaVersion: item.schemaVersion,
        occurredAt: item.occurredAt ?? recordedAt,
        recordedAt,
        actorRef: item.actorRef,
        idempotencyKey: item.idempotencyKey,
        payload: item.payload,
        payloadHash: item.payloadHash,
      };
      events.push(event);
      duplicates.push(false);
    }

    if (duplicates.some((d) => d === false)) {
      if (revision > 0) {
        const has = db.get('SELECT 1 AS x FROM org_stream WHERE stream_id = ?', STREAM_ID);
        if (has) {
          db.run('UPDATE org_stream SET current_revision = ?, updated_at = ? WHERE stream_id = ?',
            revision, recordedAt, STREAM_ID);
        } else {
          db.run('INSERT INTO org_stream (stream_id, current_revision, updated_at) VALUES (?, ?, ?)',
            STREAM_ID, revision, recordedAt);
        }
      }
      // 只对非重复事件应用投影，且按落库顺序
      for (let i = 0; i < events.length; i += 1) {
        if (duplicates[i]) continue;
        applyEventToDb(db, events[i]);
      }
    }

    return { events, duplicates };
  });
}

function sameRequest(row, fingerprint, payloadHash) {
  if (typeof row.request_hash === 'string' && row.request_hash !== '' && !row.request_hash.startsWith('legacy:')) {
    return row.request_hash === fingerprint;
  }
  return row.payload_hash === payloadHash;
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

function readEvents(db, streamId = STREAM_ID, { fromRevision = 1, limit = null } = {}) {
  assertStreamId(streamId);
  const rows = limit === null
    ? db.all('SELECT * FROM org_event WHERE stream_id = ? AND stream_revision >= ? ORDER BY stream_revision ASC',
      streamId, fromRevision)
    : db.all('SELECT * FROM org_event WHERE stream_id = ? AND stream_revision >= ? ORDER BY stream_revision ASC LIMIT ?',
      streamId, fromRevision, limit);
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
    roleDefinitions: db.all('SELECT * FROM org_projection_role_definition ORDER BY role_definition_id ASC'),
    roleAssignments: db.all('SELECT * FROM org_projection_role_assignment ORDER BY role_assignment_id ASC'),
    mandates: db.all('SELECT * FROM org_projection_mandate ORDER BY mandate_id ASC'),
    delegations: db.all('SELECT * FROM org_projection_delegation ORDER BY delegation_id ASC'),
    // POC-05 治理投影
    meetings: db.all('SELECT * FROM org_projection_meeting ORDER BY meeting_id ASC'),
    attendances: db.all('SELECT * FROM org_projection_attendance ORDER BY meeting_id ASC, membership_id ASC'),
    proposals: db.all('SELECT * FROM org_projection_proposal ORDER BY proposal_id ASC'),
    votes: db.all('SELECT * FROM org_projection_vote ORDER BY vote_id ASC'),
    ballots: db.all('SELECT * FROM org_projection_ballot ORDER BY vote_id ASC, membership_id ASC'),
    decisions: db.all('SELECT * FROM org_projection_decision ORDER BY decision_id ASC'),
    minutes: db.all('SELECT * FROM org_projection_minutes ORDER BY minutes_id ASC'),
    // POC-13
    agendas: db.all('SELECT * FROM org_projection_agenda ORDER BY agenda_id ASC'),
    agendaItems: db.all('SELECT * FROM org_projection_agenda_item ORDER BY agenda_id ASC, sequence ASC, agenda_item_id ASC'),
    resolutions: db.all('SELECT * FROM org_projection_resolution ORDER BY resolution_id ASC'),
  };
}

function rebuildProjection(db) {
  return rebuildProjectionInternal(db);
}

function checkIntegrity(db, { quick = false } = {}) {
  const integrity = db.integrityCheck({ quick });
  const foreignKeys = db.foreignKeyCheck();
  return { ok: integrity.ok && foreignKeys.length === 0, integrity, foreignKeys };
}

function verifyProjectionConsistency(db) {
  const actual = readProjection(db);
  const memory = createMemoryProjection();
  for (const event of readAllEvents(db)) applyEventToMemory(memory, event);
  const expected = memoryProjectionToRows(memory);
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

export { DatabaseError, EVENT_TYPES };

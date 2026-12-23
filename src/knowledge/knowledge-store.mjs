// Knowledge Store（POC-06）。
//
// 独立 SQLite（knowledge.db），与 org.db / tool-journal.db / runtime.db 分离。
// 复用 POC-01 的物理机制（WAL、事务、canonical JSON），但 schema/事件/投影独立。
//
// 关键：事件是唯一权威历史，投影是可重建读模型。
// Blob 与事件之间不允许出现不可追溯的内容失配。

import crypto from 'node:crypto';
import { openDatabase } from '../persistence/database-adapter.mjs';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import { knowledgeError, KNOWLEDGE_ERROR } from './knowledge-errors.mjs';
import {
  KNOWLEDGE_DB_SCHEMA_VERSION, KNOWLEDGE_EVENT_SCHEMA_VERSION, KNOWLEDGE_STREAM_ID,
  KNOWLEDGE_EVENT_TYPE_SET, KNOWLEDGE_KIND_SET, KNOWLEDGE_CLASSIFICATION_SET,
  SOURCE_TYPE_SET,
  knowledgeSchemaStatements, knowledgeAppendOnlyTriggers,
} from './knowledge-schema.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function nowIso() { return new Date().toISOString(); }

/**
 * 打开 Knowledge Store。
 */
export function openKnowledgeStore({ file, busyTimeoutMs = 5000 } = {}) {
  if (typeof file !== 'string' || file === '') {
    throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, 'Knowledge Store 路径不能为空');
  }
  const db = openDatabase(file, { busyTimeoutMs });

  // 版本检查
  const versionRow = db.get('PRAGMA user_version');
  const existingVersion = Number(versionRow?.user_version ?? 0);
  if (existingVersion > KNOWLEDGE_DB_SCHEMA_VERSION) {
    db.close();
    throw knowledgeError(
      KNOWLEDGE_ERROR.DB_SCHEMA_TOO_NEW,
      `知识库版本 ${existingVersion} 高于本程序支持的 ${KNOWLEDGE_DB_SCHEMA_VERSION}，拒绝打开`,
      { existingVersion, supported: KNOWLEDGE_DB_SCHEMA_VERSION },
    );
  }

  db.transaction(() => {
    for (const sql of knowledgeSchemaStatements()) db.exec(sql);
    for (const sql of knowledgeAppendOnlyTriggers()) db.exec(sql);
    db.run(
      `INSERT INTO knowledge_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`,
      'schema_version', String(KNOWLEDGE_DB_SCHEMA_VERSION),
    );
    db.run(
      `INSERT INTO knowledge_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`,
      'event_schema_version', String(KNOWLEDGE_EVENT_SCHEMA_VERSION),
    );
    db.run(
      `INSERT INTO knowledge_stream (stream_id, current_revision) VALUES (?, 0)
       ON CONFLICT(stream_id) DO NOTHING`,
      KNOWLEDGE_STREAM_ID,
    );
    db.run(`PRAGMA user_version = ${KNOWLEDGE_DB_SCHEMA_VERSION}`);
  });

  function currentRevision() {
    const row = db.get('SELECT current_revision FROM knowledge_stream WHERE stream_id = ?', KNOWLEDGE_STREAM_ID);
    return Number(row?.current_revision ?? 0);
  }

  function requestHashOf({ eventType, payload, actorRef }) {
    return sha256(canonicalJson({ eventType, payload, actorRef }));
  }

  /**
   * 追加一批知识事件（原子）。
   */
  function appendEvents(inputs, { expectedRevision = null } = {}) {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, 'appendEvents 需要非空数组');
    }
    return db.transaction(() => {
      const actual = currentRevision();
      if (expectedRevision !== null && expectedRevision !== actual) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.REVISION_CONFLICT,
          `知识库版本冲突：期望 ${expectedRevision}，实际 ${actual}`,
          { expected: expectedRevision, actual },
        );
      }

      let revision = actual;
      const applied = [];

      for (const input of inputs) {
        const {
          eventType, payload = {}, actorRef,
          idempotencyKey = null, occurredAt = null, eventId = null,
        } = input ?? {};

        if (!KNOWLEDGE_EVENT_TYPE_SET.has(eventType)) {
          throw knowledgeError(
            KNOWLEDGE_ERROR.INVALID_INPUT,
            `未知知识事件类型：${String(eventType)}`,
            { eventType },
          );
        }
        if (typeof actorRef !== 'string' || actorRef === '') {
          throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, 'actorRef 必须是非空字符串');
        }

        const requestHash = requestHashOf({ eventType, payload, actorRef });

        // 幂等
        if (idempotencyKey !== null) {
          const prior = db.get(
            'SELECT request_hash, event_id FROM knowledge_idempotency WHERE key = ?',
            idempotencyKey,
          );
          if (prior) {
            if (prior.request_hash !== requestHash) {
              throw knowledgeError(
                KNOWLEDGE_ERROR.IDEMPOTENCY_CONFLICT,
                `幂等键冲突：${idempotencyKey} 已有不同内容`,
                { idempotencyKey },
              );
            }
            applied.push({ eventId: prior.event_id, replayed: true });
            continue;
          }
        }

        revision += 1;
        const effectiveEventId = eventId ?? `kev-${crypto.randomBytes(10).toString('hex')}`;
        const recordedAt = nowIso();

        db.run(
          `INSERT INTO knowledge_event (
             event_id, schema_version, stream_id, stream_revision, event_type,
             occurred_at, recorded_at, payload_json, request_hash, idempotency_key, actor_ref
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          effectiveEventId, KNOWLEDGE_EVENT_SCHEMA_VERSION, KNOWLEDGE_STREAM_ID, revision,
          eventType, occurredAt ?? recordedAt, recordedAt,
          canonicalJson(payload), requestHash, idempotencyKey, actorRef,
        );

        if (idempotencyKey !== null) {
          db.run(
            'INSERT INTO knowledge_idempotency (key, request_hash, event_id, created_at) VALUES (?,?,?,?)',
            idempotencyKey, requestHash, effectiveEventId, recordedAt,
          );
        }

        applyEventInPlace(db, {
          eventId: effectiveEventId, streamRevision: revision, eventType,
          recordedAt, payload,
        });

        applied.push({ eventId: effectiveEventId, revision, replayed: false });
      }

      db.run(
        'UPDATE knowledge_stream SET current_revision = ? WHERE stream_id = ?',
        revision, KNOWLEDGE_STREAM_ID,
      );

      return { applied, revision };
    });
  }

  function readAllEvents() {
    return db.all('SELECT * FROM knowledge_event ORDER BY stream_revision ASC').map(rowToEvent);
  }

  function getItem(itemId) {
    const row = db.get('SELECT * FROM knowledge_projection_item WHERE item_id = ?', itemId);
    return row ? rowToItem(row) : null;
  }

  function listItems({ kind = null, ownerPrincipalId = null, committeeId = null, status = null } = {}) {
    const where = [];
    const params = [];
    if (kind !== null) { where.push('kind = ?'); params.push(kind); }
    if (ownerPrincipalId !== null) { where.push('owner_principal_id = ?'); params.push(ownerPrincipalId); }
    if (committeeId !== null) { where.push('committee_id = ?'); params.push(committeeId); }
    if (status !== null) { where.push('status = ?'); params.push(status); }
    const sql = `SELECT * FROM knowledge_projection_item
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY created_at ASC`;
    return db.all(sql, ...params).map(rowToItem);
  }

  function getVersion(itemId, version) {
    const row = db.get(
      'SELECT * FROM knowledge_projection_version WHERE item_id = ? AND version = ?',
      itemId, version,
    );
    return row ? rowToVersion(row) : null;
  }

  function listVersions(itemId) {
    return db.all(
      'SELECT * FROM knowledge_projection_version WHERE item_id = ? ORDER BY version ASC',
      itemId,
    ).map(rowToVersion);
  }

  function listReferences(itemId) {
    return db.all(
      'SELECT * FROM knowledge_projection_reference WHERE item_id = ? ORDER BY created_at ASC',
      itemId,
    ).map(rowToReference);
  }

  function rebuildProjection() {
    return db.transaction(() => {
      db.exec('DELETE FROM knowledge_projection_item');
      db.exec('DELETE FROM knowledge_projection_version');
      db.exec('DELETE FROM knowledge_projection_reference');
      const events = db.all('SELECT * FROM knowledge_event ORDER BY stream_revision ASC').map(rowToEvent);
      for (const event of events) applyEventInPlace(db, event);
      return { applied: events.length };
    });
  }

  function verifyProjectionConsistency() {
    const actual = {
      items: db.all('SELECT * FROM knowledge_projection_item ORDER BY item_id ASC'),
      versions: db.all('SELECT * FROM knowledge_projection_version ORDER BY item_id ASC, version ASC'),
      references: db.all('SELECT * FROM knowledge_projection_reference ORDER BY reference_id ASC'),
    };
    // 用临时内存重建比较
    const mem = { items: new Map(), versions: new Map(), references: new Map() };
    for (const event of readAllEvents()) applyEventToMemory(mem, event);
    const expected = {
      items: [...mem.items.values()].sort((a, b) => a.item_id.localeCompare(b.item_id)),
      versions: [...mem.versions.values()].sort(
        (a, b) => a.item_id.localeCompare(b.item_id) || a.version - b.version,
      ),
      references: [...mem.references.values()].sort((a, b) => a.reference_id.localeCompare(b.reference_id)),
    };
    return {
      ok: canonicalJson(actual) === canonicalJson(expected),
      actual,
      expected,
    };
  }

  function checkIntegrity() {
    const integrity = db.integrityCheck();
    const foreignKeys = db.foreignKeyCheck();
    // 事件 revision 必须从 1 连续
    const rows = db.all('SELECT stream_revision FROM knowledge_event ORDER BY stream_revision ASC');
    const gaps = [];
    rows.forEach((row, i) => {
      if (Number(row.stream_revision) !== i + 1) {
        gaps.push({ expected: i + 1, actual: Number(row.stream_revision) });
      }
    });
    return {
      ok: integrity.ok && foreignKeys.length === 0 && gaps.length === 0,
      integrity, foreignKeys, gaps,
    };
  }

  // ---- POC-10：修改提案（外部知识源）----
  //
  // 提案不是知识项版本：它绑定「某个 Vault 文件在某个 Hash 时刻的内容」，
  // 应用前必须重新读取并比对 Hash（CAS），不一致一律拒绝。

  const PROPOSAL_STATUS = Object.freeze([
    'pending', 'approved', 'applied', 'stale', 'failed', 'withdrawn',
  ]);

  function createProposal(input) {
    const {
      proposalId, sourceId, relativePath, baseContentHash, proposedContentHash,
      proposedContent, contentSize, reason = '', actorRef, runId = null, createdAt,
    } = input ?? {};
    void PROPOSAL_STATUS;
    for (const [field, value] of Object.entries({
      proposalId, sourceId, relativePath, baseContentHash, proposedContentHash, proposedContent, actorRef,
    })) {
      if (typeof value !== 'string' || value === '') {
        throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, `提案字段 ${field} 必须是非空字符串`, { field });
      }
    }
    db.run(
      `INSERT INTO knowledge_change_proposal (
         proposal_id, source_id, relative_path, base_content_hash, proposed_content_hash,
         proposed_content, content_size, reason, actor_ref, run_id, status, created_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?, 'pending', ?)`,
      proposalId, sourceId, relativePath, baseContentHash, proposedContentHash,
      proposedContent, Number(contentSize), String(reason), actorRef, runId,
      createdAt ?? nowIso(),
    );
    return getProposal(proposalId);
  }

  function getProposal(proposalId) {
    const row = db.get('SELECT * FROM knowledge_change_proposal WHERE proposal_id = ?', proposalId);
    return row ? rowToProposal(row) : null;
  }

  function listProposals({ status = null, sourceId = null, limit = 50 } = {}) {
    const where = [];
    const params = [];
    if (status !== null) { where.push('status = ?'); params.push(status); }
    if (sourceId !== null) { where.push('source_id = ?'); params.push(sourceId); }
    const sql = `SELECT * FROM knowledge_change_proposal
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY created_at DESC LIMIT ?`;
    return db.all(sql, ...params, Math.max(1, Math.min(200, Number(limit) || 50)))
      .map(rowToProposal);
  }

  /** 标记批准。只有 pending 可被批准；重复批准返回 null。 */
  function markProposalApproved(proposalId, { approvedBy, at = null } = {}) {
    const result = db.run(
      `UPDATE knowledge_change_proposal SET status = 'approved', approved_at = ?, approved_by = ?
       WHERE proposal_id = ? AND status = 'pending'`,
      at ?? nowIso(), String(approvedBy ?? ''), proposalId,
    );
    return Number(result?.changes ?? 0) === 1 ? getProposal(proposalId) : null;
  }

  /** 标记已应用（只有 approved 可被应用）。 */
  function markProposalApplied(proposalId, { appliedHash, at = null } = {}) {
    const result = db.run(
      `UPDATE knowledge_change_proposal SET status = 'applied', applied_at = ?, applied_hash = ?, last_error = NULL
       WHERE proposal_id = ? AND status = 'approved'`,
      at ?? nowIso(), String(appliedHash ?? ''), proposalId,
    );
    return Number(result?.changes ?? 0) === 1 ? getProposal(proposalId) : null;
  }

  /** 标记失效 / 失败（用于 Hash 冲突与写入失败）。 */
  function markProposalProblem(proposalId, { status = 'failed', error = '' } = {}) {
    if (!['stale', 'failed', 'withdrawn'].includes(status)) {
      throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, `不支持的提案状态：${status}`);
    }
    const result = db.run(
      `UPDATE knowledge_change_proposal SET status = ?, last_error = ?
       WHERE proposal_id = ? AND status IN ('pending','approved')`,
      status, String(error).slice(0, 500), proposalId,
    );
    return Number(result?.changes ?? 0) === 1 ? getProposal(proposalId) : null;
  }

  async function backupTo(target) {
    return db.backupTo(target);
  }

  function close() { db.close(); }

  return {
    file,
    dbSchemaVersion: KNOWLEDGE_DB_SCHEMA_VERSION,
    eventSchemaVersion: KNOWLEDGE_EVENT_SCHEMA_VERSION,
    streamId: KNOWLEDGE_STREAM_ID,
    appendEvents,
    appendEvent: (input, opts) => appendEvents([input], opts).applied[0],
    readAllEvents,
    getItem,
    listItems,
    getVersion,
    listVersions,
    listReferences,
    currentRevision,
    // POC-10 提案
    createProposal,
    getProposal,
    listProposals,
    markProposalApproved,
    markProposalApplied,
    markProposalProblem,
    rebuildProjection,
    verifyProjectionConsistency,
    checkIntegrity,
    backupTo,
    close,
    __rawDatabaseForTests: db,
  };
}

// ---------------------------------------------------------------------------
// 行映射
// ---------------------------------------------------------------------------

function rowToEvent(row) {
  return {
    eventId: row.event_id,
    schemaVersion: Number(row.schema_version),
    streamId: row.stream_id,
    streamRevision: Number(row.stream_revision),
    eventType: row.event_type,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    payload: JSON.parse(row.payload_json),
    requestHash: row.request_hash,
    idempotencyKey: row.idempotency_key,
    actorRef: row.actor_ref,
  };
}

function rowToProposal(row) {
  return {
    proposalId: row.proposal_id,
    sourceId: row.source_id,
    relativePath: row.relative_path,
    baseContentHash: row.base_content_hash,
    proposedContentHash: row.proposed_content_hash,
    proposedContent: row.proposed_content,
    contentSize: Number(row.content_size),
    reason: row.reason,
    actorRef: row.actor_ref,
    runId: row.run_id,
    status: row.status,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
    approvedBy: row.approved_by,
    appliedAt: row.applied_at,
    appliedHash: row.applied_hash,
    lastError: row.last_error,
  };
}

function rowToItem(row) {
  return {
    itemId: row.item_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    contentType: row.content_type,
    classification: row.classification,
    ownerPrincipalId: row.owner_principal_id,
    committeeId: row.committee_id,
    roleDefinitionId: row.role_definition_id,
    sourceRef: row.source_ref,
    sourceHash: row.source_hash,
    currentVersion: Number(row.current_version),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
  };
}

function rowToVersion(row) {
  return {
    versionId: row.version_id,
    itemId: row.item_id,
    version: Number(row.version),
    contentHash: row.content_hash,
    contentSize: Number(row.content_size),
    contentType: row.content_type,
    createdBy: row.created_by,
    createdAt: row.created_at,
    changeSummary: row.change_summary,
  };
}

function rowToReference(row) {
  return {
    referenceId: row.reference_id,
    itemId: row.item_id,
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceHash: row.source_hash,
    committeeId: row.committee_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

// ---------------------------------------------------------------------------
// 投影应用
// ---------------------------------------------------------------------------

function applyEventInPlace(db, event) {
  const p = event.payload ?? {};
  const at = event.recordedAt;

  switch (event.eventType) {
    case 'KnowledgeItemCreated': {
      db.run(
        `INSERT INTO knowledge_projection_item
           (item_id, kind, title, summary, content_type, classification,
            owner_principal_id, committee_id, role_definition_id, source_ref, source_hash,
            current_version, status, created_at, updated_at, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,1,'active',?,?,?)`,
        p.itemId, p.kind, p.title, p.summary ?? '', p.contentType, p.classification,
        p.ownerPrincipalId ?? null, p.committeeId ?? null, p.roleDefinitionId ?? null,
        p.sourceRef ?? null, p.sourceHash ?? null, at, at, p.createdBy,
      );
      db.run(
        `INSERT INTO knowledge_projection_version
           (version_id, item_id, version, content_hash, content_size, content_type,
            created_by, created_at, change_summary)
         VALUES (?,?,1,?,?,?,?,?,?)`,
        p.versionId, p.itemId, p.contentHash, p.contentSize, p.contentType,
        p.createdBy, at, p.changeSummary ?? 'initial',
      );
      return;
    }

    case 'KnowledgeVersionAdded': {
      db.run(
        `INSERT INTO knowledge_projection_version
           (version_id, item_id, version, content_hash, content_size, content_type,
            created_by, created_at, change_summary)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        p.versionId, p.itemId, p.version, p.contentHash, p.contentSize, p.contentType,
        p.createdBy, at, p.changeSummary ?? '',
      );
      db.run(
        `UPDATE knowledge_projection_item SET current_version = ?, updated_at = ?
         WHERE item_id = ?`,
        p.version, at, p.itemId,
      );
      return;
    }

    case 'KnowledgeItemArchived': {
      db.run(
        `UPDATE knowledge_projection_item SET status = 'archived', updated_at = ? WHERE item_id = ?`,
        at, p.itemId,
      );
      return;
    }

    case 'KnowledgeReferenceAdded':
    case 'KnowledgeOfficialReferenceLinked': {
      db.run(
        `INSERT INTO knowledge_projection_reference
           (reference_id, item_id, source_type, source_id, source_hash, committee_id, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(item_id, source_type, source_id) DO NOTHING`,
        p.referenceId, p.itemId, p.sourceType, p.sourceId,
        p.sourceHash ?? null, p.committeeId ?? null, p.createdBy, at,
      );
      return;
    }

    default:
      throw knowledgeError(
        KNOWLEDGE_ERROR.INVALID_INPUT,
        `投影不认识知识事件类型：${event.eventType}`,
      );
  }
}

/** 内存版投影（用于一致性校验）。 */
function applyEventToMemory(mem, event) {
  const p = event.payload ?? {};
  const at = event.recordedAt;

  switch (event.eventType) {
    case 'KnowledgeItemCreated':
      mem.items.set(p.itemId, {
        item_id: p.itemId, kind: p.kind, title: p.title, summary: p.summary ?? '',
        content_type: p.contentType, classification: p.classification,
        owner_principal_id: p.ownerPrincipalId ?? null,
        committee_id: p.committeeId ?? null,
        role_definition_id: p.roleDefinitionId ?? null,
        source_ref: p.sourceRef ?? null, source_hash: p.sourceHash ?? null,
        current_version: 1, status: 'active', created_at: at, updated_at: at,
        created_by: p.createdBy,
      });
      mem.versions.set(`${p.itemId}#1`, {
        version_id: p.versionId, item_id: p.itemId, version: 1,
        content_hash: p.contentHash, content_size: p.contentSize, content_type: p.contentType,
        created_by: p.createdBy, created_at: at, change_summary: p.changeSummary ?? 'initial',
      });
      return;

    case 'KnowledgeVersionAdded':
      mem.versions.set(`${p.itemId}#${p.version}`, {
        version_id: p.versionId, item_id: p.itemId, version: p.version,
        content_hash: p.contentHash, content_size: p.contentSize, content_type: p.contentType,
        created_by: p.createdBy, created_at: at, change_summary: p.changeSummary ?? '',
      });
      if (mem.items.has(p.itemId)) {
        const item = mem.items.get(p.itemId);
        item.current_version = p.version;
        item.updated_at = at;
      }
      return;

    case 'KnowledgeItemArchived': {
      const item = mem.items.get(p.itemId);
      if (item) { item.status = 'archived'; item.updated_at = at; }
      return;
    }

    case 'KnowledgeReferenceAdded':
    case 'KnowledgeOfficialReferenceLinked': {
      const key = `${p.itemId}|${p.sourceType}|${p.sourceId}`;
      if (!mem.references.has(key)) {
        mem.references.set(key, {
          reference_id: p.referenceId, item_id: p.itemId,
          source_type: p.sourceType, source_id: p.sourceId,
          source_hash: p.sourceHash ?? null, committee_id: p.committeeId ?? null,
          created_by: p.createdBy, created_at: at,
        });
      }
      return;
    }

    default:
      return;
  }
}

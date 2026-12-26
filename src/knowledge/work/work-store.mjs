// Knowledge WorkPackage 存储（POC-11）。
//
// 独立 SQLite（workpackage.db）：与 org / runtime / knowledge / auth 分离。
// 事件表只追加（触发器保护）；work_package 是投影。
//
// 存什么：workId / 项目 / 标题 / 目标 / 状态 / 允许来源 / manifest 引用 /
//         run-artifact-proposal 关联 / 审计事件。
// 不存什么：Vault 正文、绝对路径、凭据。

import crypto from 'node:crypto';
import { openDatabase } from '../../persistence/database-adapter.mjs';
import { canonicalJson } from '../../persistence/canonical-json.mjs';

export const WORK_DB_SCHEMA_VERSION = 7;

export const WORK_STATUS = Object.freeze({
  DRAFT: 'draft',
  READY: 'ready',
  RUNNING: 'running',
  REVIEW_REQUIRED: 'review_required',
  COMPLETED: 'completed',
  BLOCKED: 'blocked',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

/** 允许的状态转移（严格表；不在表里的一律拒绝）。 */
export const WORK_TRANSITIONS = Object.freeze({
  draft: Object.freeze(['ready', 'cancelled']),
  ready: Object.freeze(['running', 'cancelled', 'failed']),
  running: Object.freeze(['review_required', 'blocked', 'failed', 'cancelled']),
  review_required: Object.freeze(['completed', 'running', 'cancelled']),
  blocked: Object.freeze(['ready', 'failed', 'cancelled']),
  failed: Object.freeze(['cancelled']),
  completed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export const WORK_ERROR = Object.freeze({
  INVALID_INPUT: 'WORK_INVALID_INPUT',
  NOT_FOUND: 'WORK_NOT_FOUND',
  INVALID_TRANSITION: 'WORK_INVALID_TRANSITION',
  MANIFEST_REQUIRED: 'WORK_MANIFEST_REQUIRED',
  MANIFEST_FROZEN: 'WORK_MANIFEST_FROZEN',
  RUN_LINK_REQUIRED: 'WORK_RUN_LINK_REQUIRED',
  RUN_NOT_TERMINAL: 'WORK_RUN_NOT_TERMINAL',
  RUN_OUTCOME_UNKNOWN: 'WORK_RUN_OUTCOME_UNKNOWN',
  OUTPUT_REQUIRED: 'WORK_OUTPUT_REQUIRED',
  ACCEPTANCE_CRITERIA_INVALID: 'WORK_ACCEPTANCE_CRITERIA_INVALID',
  ACCEPTANCE_CRITERIA_FROZEN: 'WORK_ACCEPTANCE_CRITERIA_FROZEN',
  ACCEPTANCE_CRITERIA_UNMET: 'WORK_ACCEPTANCE_CRITERIA_UNMET',
  REVIEW_REQUIRED: 'WORK_REVIEW_REQUIRED',
  REVIEW_NOT_FOUND: 'WORK_REVIEW_NOT_FOUND',
  REVIEW_REJECTED: 'WORK_REVIEW_REJECTED',
  REVIEW_STALE: 'WORK_REVIEW_STALE',
  REVIEW_UNAUTHORIZED: 'WORK_REVIEW_UNAUTHORIZED',
  REVIEWER_NOT_MEMBER: 'WORK_REVIEWER_NOT_MEMBER',
  REVIEWER_IS_AGENT: 'WORK_REVIEWER_IS_AGENT',
  EVIDENCE_REQUIRED: 'WORK_EVIDENCE_REQUIRED',
  SOURCE_UNVERIFIED: 'WORK_SOURCE_UNVERIFIED',
  EVIDENCE_INVALID: 'WORK_EVIDENCE_INVALID',
  DB_SCHEMA_TOO_NEW: 'WORK_DB_SCHEMA_TOO_NEW',
});

export class WorkError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'WorkError';
    this.code = code;
    this.details = details;
  }
}

export function workError(code, message, details = null) {
  return new WorkError(code, message, details);
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function nowIso() { return new Date().toISOString(); }

/** 建表（幂等）。 */
function schemaStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS work_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS work_event (
       event_id TEXT PRIMARY KEY,
       schema_version INTEGER NOT NULL,
       occurred_at TEXT NOT NULL,
       event_type TEXT NOT NULL,
       payload_json TEXT NOT NULL,
       actor_ref TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS work_package (
       work_id TEXT PRIMARY KEY,
       project_id TEXT NOT NULL,
       committee_id TEXT NOT NULL,
       title TEXT NOT NULL,
       objective TEXT NOT NULL,
       status TEXT NOT NULL,
       created_by TEXT NOT NULL,
       allowed_source_ids_json TEXT NOT NULL,
       context_manifest_id TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       outcome_note TEXT,
       acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
       criteria_frozen_at TEXT,
       resolution_id TEXT,
       agenda_item_id TEXT,
       mandate_id TEXT
     )`,
    `CREATE TABLE IF NOT EXISTS work_context_manifest (
       manifest_id TEXT PRIMARY KEY,
       work_id TEXT NOT NULL,
       manifest_hash TEXT NOT NULL,
       payload_json TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS work_link (
       link_id TEXT PRIMARY KEY,
       work_id TEXT NOT NULL,
       link_type TEXT NOT NULL,
       ref_id TEXT NOT NULL,
       created_at TEXT NOT NULL,
       meta_json TEXT NOT NULL DEFAULT '{}',
       UNIQUE (work_id, link_type, ref_id)
     )`,
    `CREATE TABLE IF NOT EXISTS work_review (
       review_id TEXT PRIMARY KEY,
       work_id TEXT NOT NULL,
       reviewer_principal_id TEXT NOT NULL,
       committee_id TEXT NOT NULL,
       membership_id TEXT NOT NULL,
       criteria_snapshot_hash TEXT NOT NULL,
       evidence_snapshot_hash TEXT NOT NULL,
       decision TEXT NOT NULL,
       comment TEXT,
       authorization_decision_ref TEXT NOT NULL,
       snapshot_json TEXT,
       created_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_work_review_work ON work_review(work_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS work_evidence_snapshot (
       snapshot_id TEXT PRIMARY KEY,
       work_id TEXT NOT NULL,
       evidence_hash TEXT NOT NULL,
       snapshot_hash TEXT,
       event_id TEXT,
       snapshot_json TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_work_evidence_work ON work_evidence_snapshot(work_id, created_at)`,
    `CREATE TRIGGER IF NOT EXISTS work_evidence_no_update BEFORE UPDATE ON work_evidence_snapshot
       BEGIN SELECT RAISE(ABORT, 'work_evidence_snapshot is append-only'); END`,
    `CREATE TRIGGER IF NOT EXISTS work_evidence_no_delete BEFORE DELETE ON work_evidence_snapshot
       BEGIN SELECT RAISE(ABORT, 'work_evidence_snapshot is append-only'); END`,
    `CREATE TRIGGER IF NOT EXISTS work_review_no_update BEFORE UPDATE ON work_review
       BEGIN SELECT RAISE(ABORT, 'work_review is append-only'); END`,
    `CREATE TRIGGER IF NOT EXISTS work_review_no_delete BEFORE DELETE ON work_review
       BEGIN SELECT RAISE(ABORT, 'work_review is append-only'); END`,
    `CREATE INDEX IF NOT EXISTS idx_work_package_project ON work_package (project_id)`,
    `CREATE INDEX IF NOT EXISTS idx_work_package_status ON work_package (status)`,
    `CREATE INDEX IF NOT EXISTS idx_work_link_work ON work_link (work_id)`,
  ];
}

function appendOnlyTriggers() {
  return [
    `CREATE TRIGGER IF NOT EXISTS work_event_no_update BEFORE UPDATE ON work_event
       BEGIN SELECT RAISE(ABORT, 'work_event is append-only'); END`,
    `CREATE TRIGGER IF NOT EXISTS work_event_no_delete BEFORE DELETE ON work_event
       BEGIN SELECT RAISE(ABORT, 'work_event is append-only'); END`,
  ];
}

/** 去掉上面误写的占位语句（保留列表干净）。 */
function filterStatements(list) {
  return list.filter((sql) => !sql.includes('work_event_no_update BEFORE'));
}

export function openWorkStore({ file, busyTimeoutMs = 5000 } = {}) {
  if (typeof file !== 'string' || file === '') {
    throw workError(WORK_ERROR.INVALID_INPUT, 'Work Store 路径不能为空');
  }
  const db = openDatabase(file, { busyTimeoutMs });
  const row = db.get('PRAGMA user_version');
  const existing = Number(row?.user_version ?? 0);
  if (existing > WORK_DB_SCHEMA_VERSION) {
    db.close();
    throw workError(WORK_ERROR.DB_SCHEMA_TOO_NEW, `Work 库版本 ${existing} 高于支持的 ${WORK_DB_SCHEMA_VERSION}`);
  }
  // v1 → v2：补 Acceptance Criteria 列（老库无损升级）
  const columns = new Set(db.all('PRAGMA table_info(work_package)').map((r) => r.name));
  if (columns.size > 0 && !columns.has('acceptance_criteria_json')) {
    db.exec(`ALTER TABLE work_package ADD COLUMN acceptance_criteria_json TEXT NOT NULL DEFAULT '[]'`);
  }
  if (columns.size > 0 && !columns.has('criteria_frozen_at')) {
    db.exec(`ALTER TABLE work_package ADD COLUMN criteria_frozen_at TEXT`);
  }
  const reviewCols = new Set(db.all('PRAGMA table_info(work_review)').map((r) => r.name));
  if (reviewCols.size > 0 && !reviewCols.has('snapshot_json')) {
    db.exec(`ALTER TABLE work_review ADD COLUMN snapshot_json TEXT`);
  }
  const workCols = new Set(db.all('PRAGMA table_info(work_package)').map((r) => r.name));
  for (const col of ['resolution_id', 'agenda_item_id', 'mandate_id']) {
    if (workCols.size > 0 && !workCols.has(col)) db.exec(`ALTER TABLE work_package ADD COLUMN ${col} TEXT`);
  }
  const evidenceCols = new Set(db.all('PRAGMA table_info(work_evidence_snapshot)').map((r) => r.name));
  if (evidenceCols.size > 0 && !evidenceCols.has('snapshot_hash')) db.exec('ALTER TABLE work_evidence_snapshot ADD COLUMN snapshot_hash TEXT');
  if (evidenceCols.size > 0 && !evidenceCols.has('event_id')) db.exec('ALTER TABLE work_evidence_snapshot ADD COLUMN event_id TEXT');
  db.transaction(() => {
    for (const sql of filterStatements(schemaStatements())) db.exec(sql);
    for (const sql of appendOnlyTriggers()) db.exec(sql);
    db.run(`INSERT INTO work_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO NOTHING`,
      String(WORK_DB_SCHEMA_VERSION));
    db.run(`PRAGMA user_version = ${WORK_DB_SCHEMA_VERSION}`);
  });

  function appendEvent({ eventType, payload, actorRef = 'system', eventId = null, occurredAt = null }) {
    const id = eventId ?? `wev-${crypto.randomBytes(10).toString('hex')}`;
    const at = occurredAt ?? nowIso();
    db.run(
      `INSERT INTO work_event (event_id, schema_version, occurred_at, event_type, payload_json, actor_ref)
       VALUES (?,?,?,?,?,?)`,
      id, WORK_DB_SCHEMA_VERSION, at, eventType, canonicalJson(payload ?? {}), String(actorRef),
    );
    return { eventId: id, at };
  }

  function listEvents() {
    return db.all('SELECT * FROM work_event ORDER BY occurred_at ASC, rowid ASC').map((r) => ({
      eventId: r.event_id, occurredAt: r.occurred_at, eventType: r.event_type,
      payload: JSON.parse(r.payload_json), actorRef: r.actor_ref,
    }));
  }

  function insertWork(w) {
    db.run(
      `INSERT INTO work_package (work_id, project_id, committee_id, title, objective, status,
         created_by, allowed_source_ids_json, context_manifest_id, created_at, updated_at, outcome_note,
         acceptance_criteria_json, criteria_frozen_at, resolution_id, agenda_item_id, mandate_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,NULL,?,?,?)`,
      w.workId, w.projectId, w.committeeId, w.title, w.objective, w.status,
      w.createdBy, canonicalJson(w.allowedSourceIds ?? []), w.contextManifestId ?? null,
      w.createdAt, w.updatedAt, canonicalJson(w.acceptanceCriteria ?? []),
      w.resolutionId ?? null, w.agendaItemId ?? null, w.mandateId ?? null,
    );
    return getWork(w.workId);
  }

  function insertReview(review) {
    db.run(
      `INSERT INTO work_review
       (review_id, work_id, reviewer_principal_id, committee_id, membership_id,
        criteria_snapshot_hash, evidence_snapshot_hash, decision, comment,
        authorization_decision_ref, snapshot_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      review.reviewId, review.workId, review.reviewerPrincipalId, review.committeeId,
      review.membershipId, review.criteriaSnapshotHash, review.evidenceSnapshotHash,
      review.decision, review.comment ?? null, review.authorizationDecisionRef,
      review.snapshot ? canonicalJson(review.snapshot) : null, review.createdAt,
    );
    return getReview(review.reviewId);
  }
  function insertReviewWithEvent(review, event) {
    return db.transaction(() => {
      const record = insertReview(review);
      appendEvent(event);
      return record;
    });
  }

  function getReview(reviewId) {
    const r = db.get('SELECT * FROM work_review WHERE review_id = ?', reviewId);
    return r ? {
      reviewId: r.review_id, workId: r.work_id, reviewerPrincipalId: r.reviewer_principal_id,
      committeeId: r.committee_id, membershipId: r.membership_id,
      criteriaSnapshotHash: r.criteria_snapshot_hash, evidenceSnapshotHash: r.evidence_snapshot_hash,
      decision: r.decision, comment: r.comment, authorizationDecisionRef: r.authorization_decision_ref,
      snapshot: r.snapshot_json ? JSON.parse(r.snapshot_json) : null,
      createdAt: r.created_at,
    } : null;
  }
  function listReviews(workId) {
    return db.all('SELECT review_id FROM work_review WHERE work_id = ? ORDER BY created_at ASC, rowid ASC', workId).map((r) => getReview(r.review_id));
  }

  function insertEvidenceSnapshot({ snapshotId, workId, evidenceHash, snapshotHash, eventId = null, snapshot, createdAt }) {
    const fullHash = snapshotHash ?? sha256(canonicalJson(snapshot));
    db.run(
      `INSERT INTO work_evidence_snapshot (snapshot_id, work_id, evidence_hash, snapshot_hash, event_id, snapshot_json, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      snapshotId, workId, evidenceHash, fullHash, eventId, canonicalJson(snapshot), createdAt,
    );
    return getEvidenceSnapshot(snapshotId);
  }

  /** Snapshot + Event 必须同一事务；失败整体回滚。 */
  function insertEvidenceSnapshotWithEvent({ snapshotId, workId, evidenceHash, snapshotHash, snapshot, createdAt, event }) {
    return db.transaction(() => {
      const eventId = event?.eventId ?? `wev-${crypto.randomBytes(10).toString('hex')}`;
      const record = insertEvidenceSnapshot({
        snapshotId, workId, evidenceHash, snapshotHash, eventId, snapshot, createdAt,
      });
      appendEvent({ ...event, eventId });
      return record;
    });
  }

  function getEvidenceSnapshot(snapshotId) {
    const r = db.get('SELECT * FROM work_evidence_snapshot WHERE snapshot_id = ?', snapshotId);
    if (!r) return null;
    const snapshot = JSON.parse(r.snapshot_json);
    const expectedSnapshotHash = sha256(canonicalJson(snapshot));
    return {
      snapshotId: r.snapshot_id, workId: r.work_id, evidenceHash: r.evidence_hash,
      snapshotHash: r.snapshot_hash ?? expectedSnapshotHash,
      snapshotHashValid: (r.snapshot_hash ?? expectedSnapshotHash) === expectedSnapshotHash,
      eventId: r.event_id ?? null,
      snapshot, createdAt: r.created_at,
    };
  }

  function latestEvidenceSnapshot(workId) {
    const r = db.get('SELECT * FROM work_evidence_snapshot WHERE work_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', workId);
    return r ? {
      snapshotId: r.snapshot_id, workId: r.work_id, evidenceHash: r.evidence_hash,
      snapshot: JSON.parse(r.snapshot_json), createdAt: r.created_at,
    } : null;
  }

  function getWork(workId) {
    const r = db.get('SELECT * FROM work_package WHERE work_id = ?', workId);
    return r ? rowToWork(r) : null;
  }

  function listWorks({ committeeId = null, projectId = null, status = null } = {}) {
    const where = []; const params = [];
    if (committeeId !== null) { where.push('committee_id = ?'); params.push(committeeId); }
    if (projectId !== null) { where.push('project_id = ?'); params.push(projectId); }
    if (status !== null) { where.push('status = ?'); params.push(status); }
    const sql = `SELECT * FROM work_package ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY created_at ASC`;
    return db.all(sql, ...params).map(rowToWork);
  }

  function updateWorkStatus(workId, from, to, { outcomeNote = null } = {}) {
    const res = db.run(
      `UPDATE work_package SET status = ?, updated_at = ?, outcome_note = COALESCE(?, outcome_note)
       WHERE work_id = ? AND status = ?`,
      to, nowIso(), outcomeNote, workId, from,
    );
    return Number(res?.changes ?? 0) === 1;
  }

  function setAcceptanceCriteria(workId, criteria, frozenAt = null) {
    db.run(`UPDATE work_package SET acceptance_criteria_json = ?, criteria_frozen_at = COALESCE(?, criteria_frozen_at), updated_at = ? WHERE work_id = ?`,
      canonicalJson(criteria ?? []), frozenAt, nowIso(), workId);
  }

  function setManifestId(workId, manifestId) {
    db.run('UPDATE work_package SET context_manifest_id = ?, updated_at = ? WHERE work_id = ?',
      manifestId, nowIso(), workId);
  }

  function insertManifest({ manifestId, workId, manifestHash, payload, createdAt }) {
    db.run(
      `INSERT INTO work_context_manifest (manifest_id, work_id, manifest_hash, payload_json, created_at)
       VALUES (?,?,?,?,?)`,
      manifestId, workId, manifestHash, canonicalJson(payload), createdAt,
    );
    return getManifest(manifestId);
  }

  function getManifest(manifestId) {
    const r = db.get('SELECT * FROM work_context_manifest WHERE manifest_id = ?', manifestId);
    return r ? {
      manifestId: r.manifest_id, workId: r.work_id, manifestHash: r.manifest_hash,
      payload: JSON.parse(r.payload_json), createdAt: r.created_at,
    } : null;
  }

  function listManifests(workId) {
    return db.all('SELECT manifest_id, work_id, manifest_hash, created_at FROM work_context_manifest WHERE work_id = ? ORDER BY created_at ASC', workId)
      .map((r) => ({ manifestId: r.manifest_id, workId: r.work_id, manifestHash: r.manifest_hash, createdAt: r.created_at }));
  }

  function addLink({ workId, linkType, refId, meta = {} }) {
    const linkId = `wlnk-${crypto.randomBytes(6).toString('hex')}`;
    const res = db.run(
      `INSERT INTO work_link (link_id, work_id, link_type, ref_id, created_at, meta_json)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(work_id, link_type, ref_id) DO NOTHING`,
      linkId, workId, linkType, refId, nowIso(), canonicalJson(meta),
    );
    return { added: Number(res?.changes ?? 0) === 1, linkId };
  }

  function listLinks(workId, linkType = null) {
    const sql = linkType
      ? 'SELECT * FROM work_link WHERE work_id = ? AND link_type = ? ORDER BY created_at ASC'
      : 'SELECT * FROM work_link WHERE work_id = ? ORDER BY created_at ASC';
    const rows = linkType ? db.all(sql, workId, linkType) : db.all(sql, workId);
    return rows.map((r) => ({
      linkId: r.link_id, workId: r.work_id, linkType: r.link_type, refId: r.ref_id,
      createdAt: r.created_at, meta: JSON.parse(r.meta_json),
    }));
  }

  function rebuildProjection() {
    return db.transaction(() => {
      db.exec('DELETE FROM work_package');
      db.exec('DELETE FROM work_context_manifest');
      db.exec('DELETE FROM work_link');
      for (const e of listEvents()) applyEvent(e);
      return { applied: listEvents().length };
    });
  }

  function applyEvent(e) {
    const p = e.payload ?? {};
    switch (e.eventType) {
      case 'WorkPackageCreated':
        db.run(
          `INSERT OR IGNORE INTO work_package (work_id, project_id, committee_id, title, objective, status,
             created_by, allowed_source_ids_json, context_manifest_id, created_at, updated_at, outcome_note,
             acceptance_criteria_json, criteria_frozen_at)
           VALUES (?,?,?,?,?,?,?,?,NULL,?,?,NULL,?,NULL)`,
          p.workId, p.projectId, p.committeeId, p.title, p.objective, p.status ?? WORK_STATUS.DRAFT,
          p.createdBy, canonicalJson(p.allowedSourceIds ?? []), e.occurredAt, e.occurredAt,
          canonicalJson(p.acceptanceCriteria ?? []),
        );
        return;
      case 'WorkPackageStatusChanged':
        db.run(
          `UPDATE work_package SET status = ?, updated_at = ?, outcome_note = COALESCE(?, outcome_note)
           WHERE work_id = ?`,
          p.to, e.occurredAt, p.outcomeNote ?? null, p.workId,
        );
        return;
      case 'WorkContextManifestSet':
        db.run(
          `INSERT OR IGNORE INTO work_context_manifest (manifest_id, work_id, manifest_hash, payload_json, created_at)
           VALUES (?,?,?,?,?)`,
          p.manifestId, p.workId, p.manifestHash, canonicalJson(p), e.occurredAt,
        );
        db.run('UPDATE work_package SET context_manifest_id = ?, updated_at = ? WHERE work_id = ?',
          p.manifestId, e.occurredAt, p.workId);
        return;
      case 'WorkLinkAdded':
        db.run(
          `INSERT OR IGNORE INTO work_link (link_id, work_id, link_type, ref_id, created_at, meta_json)
           VALUES (?,?,?,?,?,?)`,
          p.linkId, p.workId, p.linkType, p.refId, e.occurredAt, canonicalJson(p.meta ?? {}),
        );
        return;
      default:
        return;
    }
  }

  function checkIntegrity() {
    const integrity = db.integrityCheck();
    return { ok: integrity.ok, integrity };
  }

  async function backupTo(target) {
    return db.backupTo(target);
  }

  function close() { db.close(); }

  return Object.freeze({
    file,
    dbSchemaVersion: WORK_DB_SCHEMA_VERSION,
    appendEvent, listEvents, applyEvent,
    insertWork, getWork, listWorks, updateWorkStatus, setManifestId, setAcceptanceCriteria,
    insertManifest, getManifest, listManifests,
    addLink, listLinks,
    insertReview, insertReviewWithEvent, getReview, listReviews,
    insertEvidenceSnapshot, insertEvidenceSnapshotWithEvent, getEvidenceSnapshot, latestEvidenceSnapshot,
    transaction: (fn) => db.transaction(fn),
    rebuildProjection, checkIntegrity, backupTo, close,
    __rawDatabaseForTests: db,
  });
}

function rowToWork(r) {
  return {
    workId: r.work_id,
    projectId: r.project_id,
    committeeId: r.committee_id,
    title: r.title,
    objective: r.objective,
    status: r.status,
    createdBy: r.created_by,
    allowedSourceIds: JSON.parse(r.allowed_source_ids_json),
    contextManifestId: r.context_manifest_id,
    acceptanceCriteria: JSON.parse(r.acceptance_criteria_json ?? '[]'),
    criteriaFrozenAt: r.criteria_frozen_at ?? null,
    resolutionId: r.resolution_id ?? null,
    agendaItemId: r.agenda_item_id ?? null,
    mandateId: r.mandate_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    outcomeNote: r.outcome_note,
  };
}

export function manifestHashOf(payload) {
  return sha256(canonicalJson(payload));
}

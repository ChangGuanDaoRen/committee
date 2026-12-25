// Agent Session Store（SQLite / node:sqlite，POC-12.4 schema v2）。
//
// 分工：Session（长期上下文）/ Event（追加式执行事实）/ Checkpoint（恢复快照）。
// 数据库级约束：event/checkpoint 禁止 UPDATE/DELETE；事件 sequence 事务内分配；
// Checkpoint 与 Session.lastCheckpointId 同事务更新。
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const AGENT_SESSION_SCHEMA_VERSION = 2;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_session (
  session_id TEXT PRIMARY KEY,
  agent_principal_id TEXT NOT NULL,
  committee_id TEXT NOT NULL,
  project_id TEXT,
  work_id TEXT,
  status TEXT NOT NULL,
  current_run_id TEXT,
  context_manifest_ref TEXT,
  session_version INTEGER NOT NULL,
  last_checkpoint_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_session_principal ON agent_session(agent_principal_id);
CREATE TABLE IF NOT EXISTS agent_event (
  event_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_agent_event_session ON agent_event(session_id, sequence);
CREATE TABLE IF NOT EXISTS agent_checkpoint (
  checkpoint_id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL DEFAULT 2,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  agent_principal_id TEXT,
  committee_id TEXT,
  work_id TEXT,
  turn INTEGER NOT NULL,
  state TEXT NOT NULL,
  context_manifest_id TEXT,
  context_manifest_hash TEXT,
  context_snapshot_hash TEXT,
  conversation_hash TEXT,
  conversation_snapshot_json TEXT,
  completed_tool_ids_json TEXT NOT NULL,
  tool_invocation_refs_json TEXT NOT NULL DEFAULT '[]',
  tool_results_json TEXT NOT NULL DEFAULT '[]',
  settled_model_request_ids_json TEXT NOT NULL,
  unsettled_model_request_ids_json TEXT NOT NULL DEFAULT '[]',
  pending_tool_invocation_ids_json TEXT NOT NULL DEFAULT '[]',
  budget_json TEXT NOT NULL,
  deadline_at INTEGER,
  engine_build_hash TEXT,
  phase TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoint_session ON agent_checkpoint(session_id, created_at);
CREATE TABLE IF NOT EXISTS agent_session_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS agent_event_no_update BEFORE UPDATE ON agent_event
  BEGIN SELECT RAISE(ABORT, 'agent_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_event_no_delete BEFORE DELETE ON agent_event
  BEGIN SELECT RAISE(ABORT, 'agent_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_checkpoint_no_update BEFORE UPDATE ON agent_checkpoint
  BEGIN SELECT RAISE(ABORT, 'agent_checkpoint is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_checkpoint_no_delete BEFORE DELETE ON agent_checkpoint
  BEGIN SELECT RAISE(ABORT, 'agent_checkpoint is append-only'); END;
`;

function nowIso() { return new Date().toISOString(); }

export function openAgentSessionStore({ file, busyTimeoutMs = 5000 } = {}) {
  if (!file) throw new Error('AgentSessionStore 路径不能为空');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: busyTimeoutMs });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  // v1 → v2 兼容迁移：旧库补列（只加不改，历史保留）
  const cols = new Set(db.prepare('PRAGMA table_info(agent_checkpoint)').all().map((r) => r.name));
  for (const [name, type] of [
    ['schema_version', 'INTEGER NOT NULL DEFAULT 1'], ['agent_principal_id', 'TEXT'], ['committee_id', 'TEXT'],
    ['work_id', 'TEXT'], ['context_manifest_id', 'TEXT'], ['context_manifest_hash', 'TEXT'],
    ['context_snapshot_hash', 'TEXT'], ['conversation_snapshot_json', 'TEXT'],
    ['tool_invocation_refs_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['tool_results_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['unsettled_model_request_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['pending_tool_invocation_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
  ]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE agent_checkpoint ADD COLUMN ${name} ${type}`);
  }
  db.prepare("INSERT INTO agent_session_meta (key,value) VALUES ('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(String(AGENT_SESSION_SCHEMA_VERSION));

  function upsertSession(session) {
    const existing = getSession(session.sessionId);
    if (!existing) {
      db.prepare(`INSERT INTO agent_session
        (session_id, agent_principal_id, committee_id, project_id, work_id, status,
         current_run_id, context_manifest_ref, session_version, last_checkpoint_id, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        session.sessionId, session.agentPrincipalId, session.committeeId, session.projectId ?? null,
        session.workId ?? null, session.status ?? 'active', session.currentRunId ?? null,
        session.contextManifestRef ?? null, session.sessionVersion ?? 1, session.lastCheckpointId ?? null,
        session.createdAt ?? nowIso(), session.updatedAt ?? nowIso(),
      );
      return getSession(session.sessionId);
    }
    db.prepare(`UPDATE agent_session SET status=?, current_run_id=?, context_manifest_ref=?,
      session_version=session_version+1, last_checkpoint_id=?, updated_at=? WHERE session_id=?`).run(
      session.status ?? existing.status, session.currentRunId ?? existing.currentRunId,
      session.contextManifestRef ?? existing.contextManifestRef,
      session.lastCheckpointId ?? existing.lastCheckpointId, nowIso(), session.sessionId,
    );
    return getSession(session.sessionId);
  }

  function getSession(sessionId) {
    const row = db.prepare('SELECT * FROM agent_session WHERE session_id=?').get(sessionId);
    if (!row) return null;
    return {
      sessionId: row.session_id, agentPrincipalId: row.agent_principal_id, committeeId: row.committee_id,
      projectId: row.project_id, workId: row.work_id, status: row.status,
      currentRunId: row.current_run_id, contextManifestRef: row.context_manifest_ref,
      sessionVersion: row.session_version, lastCheckpointId: row.last_checkpoint_id,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  function listSessions({ committeeId = null, limit = 100 } = {}) {
    const rows = committeeId
      ? db.prepare('SELECT * FROM agent_session WHERE committee_id=? ORDER BY updated_at DESC LIMIT ?').all(committeeId, limit)
      : db.prepare('SELECT * FROM agent_session ORDER BY updated_at DESC LIMIT ?').all(limit);
    return rows.map((row) => ({
      sessionId: row.session_id, agentPrincipalId: row.agent_principal_id, committeeId: row.committee_id,
      projectId: row.project_id, workId: row.work_id, status: row.status, currentRunId: row.current_run_id,
      sessionVersion: row.session_version, lastCheckpointId: row.last_checkpoint_id,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  }

  /** 追加事件；同 eventId 同内容幂等；事务内分配 sequence。 */
  function appendEvent({ eventId = `aev-${crypto.randomBytes(10).toString('hex')}`, sessionId, runId = null, eventType, payload = {}, createdAt = nowIso() }) {
    const payloadJson = JSON.stringify(payload);
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare('SELECT * FROM agent_event WHERE event_id=?').get(eventId);
      if (prior) {
        db.exec('COMMIT');
        if (prior.session_id !== sessionId || prior.event_type !== eventType || prior.payload_json !== payloadJson) {
          throw new Error(`Agent eventId 冲突：${eventId}`);
        }
        return { eventId, idempotent: true, sequence: prior.sequence };
      }
      const max = db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM agent_event WHERE session_id=?').get(sessionId);
      const sequence = Number(max.n) + 1;
      db.prepare(`INSERT INTO agent_event (event_id, session_id, run_id, sequence, event_type, payload_json, created_at)
        VALUES (?,?,?,?,?,?,?)`).run(eventId, sessionId, runId, sequence, eventType, payloadJson, createdAt);
      db.exec('COMMIT');
      return { eventId, sequence, idempotent: false };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  function listEvents(sessionId, { afterSequence = 0 } = {}) {
    return db.prepare('SELECT * FROM agent_event WHERE session_id=? AND sequence>? ORDER BY sequence ASC').all(sessionId, afterSequence).map((row) => ({
      eventId: row.event_id, sessionId: row.session_id, runId: row.run_id, sequence: row.sequence,
      eventType: row.event_type, payload: JSON.parse(row.payload_json), createdAt: row.created_at,
    }));
  }

  function saveCheckpoint({
    checkpointId = `ckpt-${crypto.randomBytes(10).toString('hex')}`, sessionId, runId, turn, state,
    agentPrincipalId = null, committeeId = null, workId = null,
    contextManifestId = null, contextManifestHash = null, contextSnapshotHash = null,
    contextManifestRef = null, conversationHash = null, conversationSnapshot = null,
    completedToolCallIds = [], toolInvocationRefs = [], toolResults = [], settledModelRequestIds = [],
    unsettledRequestIds = [], pendingToolInvocationIds = [], budgetSnapshot = {},
    deadlineAt = null, engineBuildHash = null, phase = null,
  }) {
    const createdAt = nowIso();
    const snapshotJson = conversationSnapshot === null ? null : JSON.stringify(conversationSnapshot);
    if (snapshotJson && Buffer.byteLength(snapshotJson, 'utf8') > 256 * 1024) {
      throw new Error('Conversation Snapshot 超过 256KB 上限，拒绝写入普通 Session Store');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO agent_checkpoint
        (checkpoint_id, schema_version, session_id, run_id, agent_principal_id, committee_id, work_id,
         turn, state, context_manifest_id, context_manifest_hash, context_snapshot_hash,
         conversation_hash, conversation_snapshot_json, completed_tool_ids_json, tool_invocation_refs_json, tool_results_json,
         settled_model_request_ids_json, unsettled_model_request_ids_json, pending_tool_invocation_ids_json,
         budget_json, deadline_at, engine_build_hash, phase, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        checkpointId, AGENT_SESSION_SCHEMA_VERSION, sessionId, runId, agentPrincipalId, committeeId, workId,
        turn, state, contextManifestId, contextManifestHash, contextSnapshotHash,
        conversationHash, snapshotJson, JSON.stringify(completedToolCallIds), JSON.stringify(toolInvocationRefs), JSON.stringify(toolResults),
        JSON.stringify(settledModelRequestIds), JSON.stringify(unsettledRequestIds), JSON.stringify(pendingToolInvocationIds),
        JSON.stringify(budgetSnapshot), deadlineAt, engineBuildHash, phase, createdAt,
      );
      db.prepare('UPDATE agent_session SET last_checkpoint_id=?, context_manifest_ref=?, current_run_id=?, updated_at=? WHERE session_id=?')
        .run(checkpointId, contextManifestRef ?? contextManifestId, runId, createdAt, sessionId);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    return getCheckpoint(checkpointId);
  }

  function getCheckpoint(id) {
    const row = db.prepare('SELECT * FROM agent_checkpoint WHERE checkpoint_id=?').get(id);
    return row ? rowToCheckpoint(row) : null;
  }

  function latestCheckpoint(sessionId) {
    const row = db.prepare('SELECT * FROM agent_checkpoint WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(sessionId);
    return row ? rowToCheckpoint(row) : null;
  }

  function rowToCheckpoint(row) {
    return {
      checkpointId: row.checkpoint_id, schemaVersion: row.schema_version,
      sessionId: row.session_id, runId: row.run_id,
      agentPrincipalId: row.agent_principal_id, committeeId: row.committee_id, workId: row.work_id,
      turn: row.turn, state: row.state,
      contextManifestId: row.context_manifest_id, contextManifestHash: row.context_manifest_hash,
      contextSnapshotHash: row.context_snapshot_hash, contextManifestRef: row.context_manifest_ref,
      conversationHash: row.conversation_hash,
      conversationSnapshot: row.conversation_snapshot_json ? JSON.parse(row.conversation_snapshot_json) : null,
      completedToolCallIds: JSON.parse(row.completed_tool_ids_json),
      toolInvocationRefs: JSON.parse(row.tool_invocation_refs_json ?? '[]'),
      toolResults: JSON.parse(row.tool_results_json ?? '[]'),
      settledModelRequestIds: JSON.parse(row.settled_model_request_ids_json),
      unsettledRequestIds: JSON.parse(row.unsettled_model_request_ids_json ?? '[]'),
      pendingToolInvocationIds: JSON.parse(row.pending_tool_invocation_ids_json ?? '[]'),
      budgetSnapshot: JSON.parse(row.budget_json), deadlineAt: row.deadline_at,
      engineBuildHash: row.engine_build_hash, phase: row.phase, createdAt: row.created_at,
    };
  }

  function checkIntegrity() {
    const problems = [];
    const orphans = db.prepare('SELECT session_id FROM agent_session WHERE last_checkpoint_id IS NOT NULL AND last_checkpoint_id NOT IN (SELECT checkpoint_id FROM agent_checkpoint)').all();
    if (orphans.length > 0) problems.push({ type: 'MISSING_CHECKPOINT', sessionIds: orphans.map((r) => r.session_id) });
    const dup = db.prepare('SELECT session_id, sequence, COUNT(*) n FROM agent_event GROUP BY session_id, sequence HAVING n>1').all();
    if (dup.length > 0) problems.push({ type: 'DUPLICATE_SEQUENCE', count: dup.length });
    return {
      ok: problems.length === 0, problems,
      schemaVersion: AGENT_SESSION_SCHEMA_VERSION,
      sessionCount: db.prepare('SELECT COUNT(*) n FROM agent_session').get().n,
      eventCount: db.prepare('SELECT COUNT(*) n FROM agent_event').get().n,
      checkpointCount: db.prepare('SELECT COUNT(*) n FROM agent_checkpoint').get().n,
    };
  }

  function close() { db.close(); }
  return { schemaVersion: AGENT_SESSION_SCHEMA_VERSION, upsertSession, getSession, listSessions, appendEvent, listEvents, saveCheckpoint, getCheckpoint, latestCheckpoint, checkIntegrity, close, __rawDatabaseForTests: db };
}

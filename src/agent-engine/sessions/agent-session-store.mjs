// Agent Session Store（SQLite / node:sqlite）。
//
// 追加式事件 + 幂等事件 ID + revision 乐观锁 + 投影查询 + Checkpoint。
// 与 Runtime Run Store 分离，但通过 session.currentRunId / event.runId 关联。
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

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
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  state TEXT NOT NULL,
  context_manifest_ref TEXT,
  conversation_hash TEXT,
  completed_tool_ids_json TEXT NOT NULL,
  settled_model_request_ids_json TEXT NOT NULL,
  unsettled_request_ids_json TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  deadline_at INTEGER,
  engine_build_hash TEXT,
  phase TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoint_session ON agent_checkpoint(session_id, created_at);
CREATE TABLE IF NOT EXISTS agent_session_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

function nowIso() { return new Date().toISOString(); }

export function openAgentSessionStore({ file, busyTimeoutMs = 5000 } = {}) {
  if (!file) throw new Error('AgentSessionStore 路径不能为空');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: busyTimeoutMs });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);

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

  /** 追加事件；同 eventId 同内容返回 idempotent=true，不同内容抛错。 */
  function appendEvent({ eventId = `aev-${crypto.randomBytes(10).toString('hex')}`, sessionId, runId = null, eventType, payload = {}, createdAt = nowIso() }) {
    const payloadJson = JSON.stringify(payload);
    const prior = db.prepare('SELECT * FROM agent_event WHERE event_id=?').get(eventId);
    if (prior) {
      if (prior.session_id !== sessionId || prior.event_type !== eventType || prior.payload_json !== payloadJson) {
        throw new Error(`Agent eventId 冲突：${eventId}`);
      }
      return { eventId, idempotent: true, sequence: prior.sequence };
    }
    const max = db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM agent_event WHERE session_id=?').get(sessionId);
    const sequence = Number(max.n) + 1;
    db.prepare(`INSERT INTO agent_event (event_id, session_id, run_id, sequence, event_type, payload_json, created_at)
      VALUES (?,?,?,?,?,?,?)`).run(eventId, sessionId, runId, sequence, eventType, payloadJson, createdAt);
    return { eventId, sequence, idempotent: false };
  }

  function listEvents(sessionId, { afterSequence = 0 } = {}) {
    return db.prepare('SELECT * FROM agent_event WHERE session_id=? AND sequence>? ORDER BY sequence ASC').all(sessionId, afterSequence).map((row) => ({
      eventId: row.event_id, sessionId: row.session_id, runId: row.run_id, sequence: row.sequence,
      eventType: row.event_type, payload: JSON.parse(row.payload_json), createdAt: row.created_at,
    }));
  }

  function saveCheckpoint({ checkpointId = `ckpt-${crypto.randomBytes(10).toString('hex')}`, sessionId, runId, turn, state, contextManifestRef = null, conversationHash = null, completedToolCallIds = [], settledModelRequestIds = [], unsettledRequestIds = [], budgetSnapshot = {}, deadlineAt = null, engineBuildHash = null, phase = null }) {
    const createdAt = nowIso();
    db.prepare(`INSERT INTO agent_checkpoint
      (checkpoint_id, session_id, run_id, turn, state, context_manifest_ref, conversation_hash,
       completed_tool_ids_json, settled_model_request_ids_json, unsettled_request_ids_json,
       budget_json, deadline_at, engine_build_hash, phase, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      checkpointId, sessionId, runId, turn, state, contextManifestRef, conversationHash,
      JSON.stringify(completedToolCallIds), JSON.stringify(settledModelRequestIds), JSON.stringify(unsettledRequestIds),
      JSON.stringify(budgetSnapshot), deadlineAt, engineBuildHash, phase, createdAt,
    );
    db.prepare('UPDATE agent_session SET last_checkpoint_id=?, updated_at=? WHERE session_id=?').run(checkpointId, createdAt, sessionId);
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
      checkpointId: row.checkpoint_id, sessionId: row.session_id, runId: row.run_id, turn: row.turn,
      state: row.state, contextManifestRef: row.context_manifest_ref, conversationHash: row.conversation_hash,
      completedToolCallIds: JSON.parse(row.completed_tool_ids_json),
      settledModelRequestIds: JSON.parse(row.settled_model_request_ids_json),
      unsettledRequestIds: JSON.parse(row.unsettled_request_ids_json),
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
    return { ok: problems.length === 0, problems, sessionCount: db.prepare('SELECT COUNT(*) n FROM agent_session').get().n, eventCount: db.prepare('SELECT COUNT(*) n FROM agent_event').get().n };
  }

  function close() { db.close(); }
  return { upsertSession, getSession, listSessions, appendEvent, listEvents, saveCheckpoint, getCheckpoint, latestCheckpoint, checkIntegrity, close };
}

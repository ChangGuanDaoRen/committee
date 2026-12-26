// Agent Session Store（SQLite / node:sqlite，POC-12.5 schema v3）。
//
// 分工：
//   agent_session        —— 长期上下文
//   agent_event          —— 追加式执行事实
//   agent_checkpoint     —— 恢复快照（不可变、Append-only）
//   agent_action_snapshot—— 模型返回的 Action Envelope（不可变、Append-only）
//   agent_model_turn     —— 每次 Model Request 的持久化状态机
//
// 数据库级约束：event/checkpoint/action_snapshot 禁止 UPDATE/DELETE；
// 事件 sequence 事务内分配；Checkpoint 与 Session.lastCheckpointId 同事务更新。
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../contracts/canonical-json.mjs';

export const AGENT_SESSION_SCHEMA_VERSION = 4;
export const MAX_CONVERSATION_SNAPSHOT_BYTES = 512 * 1024;
export const MODEL_TURN_STATES = Object.freeze([
  'prepared', 'dispatch_started', 'response_received', 'action_persisted',
  'action_applied', 'settled', 'outcome_unknown', 'failed',
]);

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
  schema_version INTEGER NOT NULL DEFAULT 3,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  agent_principal_id TEXT,
  membership_id TEXT,
  committee_id TEXT,
  work_id TEXT,
  turn INTEGER NOT NULL,
  state TEXT NOT NULL,
  context_manifest_id TEXT,
  context_manifest_hash TEXT,
  context_snapshot_hash TEXT,
  conversation_hash TEXT,
  conversation_snapshot_json TEXT,
  snapshot_hash TEXT,
  completed_tool_ids_json TEXT NOT NULL,
  tool_invocation_refs_json TEXT NOT NULL DEFAULT '[]',
  tool_call_invocations_json TEXT NOT NULL DEFAULT '[]',
  tool_results_json TEXT NOT NULL DEFAULT '[]',
  settled_model_request_ids_json TEXT NOT NULL,
  unsettled_model_request_ids_json TEXT NOT NULL DEFAULT '[]',
  pending_tool_invocation_ids_json TEXT NOT NULL DEFAULT '[]',
  pending_action_json TEXT,
  pending_action_hash TEXT,
  pending_action_turn INTEGER,
  action_snapshot_id TEXT,
  action_hash TEXT,
  response_hash TEXT,
  budget_json TEXT NOT NULL,
  deadline_at INTEGER,
  engine_build_hash TEXT,
  phase TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoint_session ON agent_checkpoint(session_id, created_at);
CREATE TABLE IF NOT EXISTS agent_action_snapshot (
  snapshot_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  run_id TEXT,
  turn INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  action_json TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  response_hash TEXT NOT NULL,
  engine_build_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_action_request ON agent_action_snapshot(request_id);
CREATE TABLE IF NOT EXISTS agent_model_turn (
  request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  turn INTEGER NOT NULL,
  state TEXT NOT NULL,
  provider_result_state TEXT,
  response_ref TEXT,
  response_hash TEXT,
  action_snapshot_id TEXT,
  action_hash TEXT,
  usage_json TEXT,
  engine_build_hash TEXT,
  provider_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_model_turn_session ON agent_model_turn(session_id, turn);
CREATE TABLE IF NOT EXISTS agent_session_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS agent_event_no_update BEFORE UPDATE ON agent_event
  BEGIN SELECT RAISE(ABORT, 'agent_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_event_no_delete BEFORE DELETE ON agent_event
  BEGIN SELECT RAISE(ABORT, 'agent_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_checkpoint_no_update BEFORE UPDATE ON agent_checkpoint
  BEGIN SELECT RAISE(ABORT, 'agent_checkpoint is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_checkpoint_no_delete BEFORE DELETE ON agent_checkpoint
  BEGIN SELECT RAISE(ABORT, 'agent_checkpoint is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_action_snapshot_no_update BEFORE UPDATE ON agent_action_snapshot
  BEGIN SELECT RAISE(ABORT, 'agent_action_snapshot is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_action_snapshot_no_delete BEFORE DELETE ON agent_action_snapshot
  BEGIN SELECT RAISE(ABORT, 'agent_action_snapshot is append-only'); END;
CREATE TRIGGER IF NOT EXISTS agent_model_turn_no_delete BEFORE DELETE ON agent_model_turn
  BEGIN SELECT RAISE(ABORT, 'agent_model_turn cannot be deleted'); END;
`;

function nowIso() { return new Date().toISOString(); }
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

export function openAgentSessionStore({ file, busyTimeoutMs = 5000 } = {}) {
  if (!file) throw new Error('AgentSessionStore 路径不能为空');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: busyTimeoutMs });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  // v1/v2 → v3 兼容迁移：旧库补列（只加不改，历史保留）
  const cols = new Set(db.prepare('PRAGMA table_info(agent_checkpoint)').all().map((r) => r.name));
  for (const [name, type] of [
    ['schema_version', 'INTEGER NOT NULL DEFAULT 1'], ['agent_principal_id', 'TEXT'], ['membership_id', 'TEXT'],
    ['committee_id', 'TEXT'], ['work_id', 'TEXT'], ['context_manifest_id', 'TEXT'], ['context_manifest_hash', 'TEXT'],
    ['context_snapshot_hash', 'TEXT'], ['conversation_snapshot_json', 'TEXT'], ['snapshot_hash', 'TEXT'],
    ['tool_invocation_refs_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['tool_call_invocations_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['tool_results_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['unsettled_model_request_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['pending_tool_invocation_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['pending_action_json', 'TEXT'], ['pending_action_hash', 'TEXT'], ['pending_action_turn', 'INTEGER'],
    ['action_snapshot_id', 'TEXT'], ['action_hash', 'TEXT'], ['response_hash', 'TEXT'],
  ]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE agent_checkpoint ADD COLUMN ${name} ${type}`);
  }
  const turnCols = new Set(db.prepare('PRAGMA table_info(agent_model_turn)').all().map((r) => r.name));
  if (!turnCols.has('engine_build_hash')) db.exec('ALTER TABLE agent_model_turn ADD COLUMN engine_build_hash TEXT');
  if (!turnCols.has('provider_id')) db.exec('ALTER TABLE agent_model_turn ADD COLUMN provider_id TEXT');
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

  // ---- Model Action Snapshot（Append-only）----

  function storeError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function saveActionSnapshot({
    snapshotId = `act-${crypto.randomBytes(10).toString('hex')}`, requestId, sessionId, runId = null,
    turn, action, responseHash, engineBuildHash = null, createdAt = nowIso(),
  }) {
    if (typeof requestId !== 'string' || requestId === '') throw storeError('ACTION_SNAPSHOT_INVALID', 'Action Snapshot 需要 requestId');
    if (typeof sessionId !== 'string' || sessionId === '') throw storeError('ACTION_SNAPSHOT_INVALID', 'Action Snapshot 需要 sessionId');
    if (!Number.isInteger(turn) || turn < 1) throw storeError('ACTION_SNAPSHOT_INVALID', 'Action Snapshot 需要合法 turn');
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') throw storeError('ACTION_SNAPSHOT_INVALID', 'Action Snapshot 需要合法 Action');
    if (typeof responseHash !== 'string' || !/^[0-9a-f]{64}$/.test(responseHash)) throw storeError('ACTION_SNAPSHOT_INVALID', 'Action Snapshot 需要合法 responseHash');
    const actionJson = canonicalJson(action);
    const actionHash = sha256(actionJson);
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare('SELECT * FROM agent_action_snapshot WHERE request_id=?').get(requestId);
      if (prior) {
        // 所有不可变绑定字段必须一致；任何不一致都不得当作 Replay 成功。
        const conflicts = [];
        if (prior.snapshot_id !== snapshotId) conflicts.push('snapshotId');
        if (prior.session_id !== sessionId) conflicts.push('sessionId');
        if ((prior.run_id ?? null) !== (runId ?? null)) conflicts.push('runId');
        if (Number(prior.turn) !== turn) conflicts.push('turn');
        if (prior.action_type !== action.type) conflicts.push('actionType');
        if (prior.action_hash !== actionHash) conflicts.push('actionHash');
        if (prior.response_hash !== responseHash) conflicts.push('responseHash');
        if ((prior.engine_build_hash ?? null) !== (engineBuildHash ?? null)) conflicts.push('engineBuildHash');
        db.exec('COMMIT');
        if (conflicts.length > 0) {
          throw storeError('ACTION_SNAPSHOT_CONFLICT', `Action Snapshot 不可变绑定冲突：${requestId}（${conflicts.join(',')}）`);
        }
        return rowToActionSnapshot(prior);
      }
      db.prepare(`INSERT INTO agent_action_snapshot
        (snapshot_id, request_id, session_id, run_id, turn, action_type, action_json, action_hash, response_hash, engine_build_hash, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        snapshotId, requestId, sessionId, runId, turn, action.type, actionJson, actionHash,
        responseHash, engineBuildHash, createdAt,
      );
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    return getActionSnapshot(requestId);
  }

  function rowToActionSnapshot(row) {
    return {
      snapshotId: row.snapshot_id, requestId: row.request_id, sessionId: row.session_id, runId: row.run_id,
      turn: row.turn, actionType: row.action_type, action: JSON.parse(row.action_json),
      actionHash: row.action_hash, responseHash: row.response_hash,
      engineBuildHash: row.engine_build_hash, createdAt: row.created_at,
    };
  }

  function getActionSnapshot(requestId) {
    const row = db.prepare('SELECT * FROM agent_action_snapshot WHERE request_id=?').get(requestId);
    return row ? rowToActionSnapshot(row) : null;
  }

  function getActionSnapshotById(snapshotId) {
    const row = db.prepare('SELECT * FROM agent_action_snapshot WHERE snapshot_id=?').get(snapshotId);
    return row ? rowToActionSnapshot(row) : null;
  }

  // ---- Model Turn State（持久化状态机）----

  const TURN_TRANSITIONS = Object.freeze({
    prepared: ['dispatch_started', 'failed', 'outcome_unknown'],
    dispatch_started: ['response_received', 'failed', 'outcome_unknown'],
    response_received: ['action_persisted', 'failed', 'outcome_unknown'],
    action_persisted: ['action_applied', 'settled', 'failed', 'outcome_unknown'],
    action_applied: ['settled', 'failed', 'outcome_unknown'],
    settled: [],
    failed: [],
    outcome_unknown: [],
  });

  function upsertModelTurn({
    requestId, sessionId, runId = null, turn, state,
    providerResultState = null, responseRef = null, responseHash = null,
    actionSnapshotId = null, actionHash = null, usage = null, settledAt = null,
    engineBuildHash = null, providerId = null,
  }) {
    if (typeof requestId !== 'string' || requestId === '') throw storeError('MODEL_TURN_INVALID', 'Model Turn 需要 requestId');
    if (!MODEL_TURN_STATES.includes(state)) throw storeError('MODEL_TURN_INVALID', `非法 Model Turn 状态：${state}`);
    const at = nowIso();
    return db.exec('BEGIN IMMEDIATE'), (() => {
      try {
        const existing = getModelTurn(requestId);
        const usageJson = usage === null || usage === undefined ? null : canonicalJson(usage);
        if (!existing) {
          db.prepare(`INSERT INTO agent_model_turn
            (request_id, session_id, run_id, turn, state, provider_result_state, response_ref, response_hash,
             action_snapshot_id, action_hash, usage_json, engine_build_hash, provider_id, created_at, updated_at, settled_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            requestId, sessionId, runId, turn, state, providerResultState, responseRef, responseHash,
            actionSnapshotId, actionHash, usageJson, engineBuildHash, providerId, at, at, settledAt,
          );
          const created = getModelTurn(requestId);
          db.exec('COMMIT');
          return created;
        }
        // 不可变身份字段：任何变化都拒绝
        const conflicts = [];
        if (existing.sessionId !== sessionId) conflicts.push('sessionId');
        if ((existing.runId ?? null) !== (runId ?? null)) conflicts.push('runId');
        if (Number(existing.turn) !== turn) conflicts.push('turn');
        if (engineBuildHash !== null && existing.engineBuildHash !== null && existing.engineBuildHash !== engineBuildHash) conflicts.push('engineBuildHash');
        if (providerId !== null && existing.providerId !== null && existing.providerId !== providerId) conflicts.push('providerId');
        // 不可变结果证据字段：null → 确定值允许补充；已确定值再次写入必须逐字段相同
        const evidenceFields = [
          ['providerResultState', providerResultState ?? null],
          ['responseRef', responseRef ?? null],
          ['responseHash', responseHash ?? null],
          ['actionSnapshotId', actionSnapshotId ?? null],
          ['actionHash', actionHash ?? null],
          ['usage', usageJson],
          ['settledAt', settledAt ?? null],
        ];
        for (const [field, next] of evidenceFields) {
          const prev = field === 'usage'
            ? (existing.usage === null || existing.usage === undefined ? null : canonicalJson(existing.usage))
            : (existing[field] ?? null);
          if (prev !== null && next !== null && prev !== next) conflicts.push(field);
        }
        if (conflicts.length > 0) {
          throw storeError('MODEL_TURN_CONFLICT', `Model Turn 不可变绑定冲突：${requestId}（${conflicts.join(',')}）`);
        }
        const terminal = ['settled', 'failed', 'outcome_unknown'].includes(existing.state);
        if (state !== existing.state) {
          const allowed = TURN_TRANSITIONS[existing.state] ?? [];
          if (!allowed.includes(state)) {
            const RANK = { prepared: 0, dispatch_started: 1, response_received: 2, action_persisted: 3, action_applied: 4, settled: 5, failed: 6, outcome_unknown: 6 };
            if (!terminal && (RANK[state] ?? 0) < (RANK[existing.state] ?? 0)) {
              db.exec('COMMIT');
              return existing;
            }
            if (terminal) {
              throw storeError('MODEL_TURN_TERMINAL', `Model Turn 已终态（${existing.state}），拒绝改为 ${state}：${requestId}`);
            }
            throw storeError('MODEL_TURN_INVALID_TRANSITION', `非法 Model Turn 状态转移：${existing.state} → ${state}（${requestId}）`);
          }
        }
        if (terminal && (state !== existing.state || evidenceFields.some(([field, next]) => {
          const prev = field === 'usage' ? (existing.usage === null ? null : canonicalJson(existing.usage)) : (existing[field] ?? null);
          return next !== null && prev !== next;
        }))) {
          throw storeError('MODEL_TURN_TERMINAL', `Model Turn 已终态（${existing.state}），拒绝修改：${requestId}`);
        }
        db.prepare(`UPDATE agent_model_turn SET state=?, provider_result_state=COALESCE(?, provider_result_state),
          response_ref=COALESCE(?, response_ref), response_hash=COALESCE(?, response_hash),
          action_snapshot_id=COALESCE(?, action_snapshot_id), action_hash=COALESCE(?, action_hash),
          usage_json=COALESCE(?, usage_json), engine_build_hash=COALESCE(?, engine_build_hash),
          provider_id=COALESCE(?, provider_id), updated_at=?, settled_at=COALESCE(?, settled_at)
          WHERE request_id=?`).run(
          state, providerResultState, responseRef, responseHash, actionSnapshotId, actionHash,
          usageJson, engineBuildHash, providerId, at, settledAt, requestId,
        );
        const updated = getModelTurn(requestId);
        db.exec('COMMIT');
        return updated;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    })();
  }

  function rowToModelTurn(row) {
    return {
      requestId: row.request_id, sessionId: row.session_id, runId: row.run_id, turn: row.turn,
      state: row.state, providerResultState: row.provider_result_state, responseRef: row.response_ref,
      responseHash: row.response_hash, actionSnapshotId: row.action_snapshot_id, actionHash: row.action_hash,
      engineBuildHash: row.engine_build_hash ?? null,
      providerId: row.provider_id ?? null,
      usage: row.usage_json ? JSON.parse(row.usage_json) : null,
      createdAt: row.created_at, updatedAt: row.updated_at, settledAt: row.settled_at,
    };
  }

  function getModelTurn(requestId) {
    const row = db.prepare('SELECT * FROM agent_model_turn WHERE request_id=?').get(requestId);
    return row ? rowToModelTurn(row) : null;
  }

  function listModelTurns(sessionId) {
    return db.prepare('SELECT * FROM agent_model_turn WHERE session_id=? ORDER BY turn ASC, rowid ASC').all(sessionId).map(rowToModelTurn);
  }

  // ---- Checkpoint ----

  function saveCheckpoint({
    checkpointId = `ckpt-${crypto.randomBytes(10).toString('hex')}`, sessionId, runId, turn, state,
    agentPrincipalId = null, membershipId = null, committeeId = null, workId = null,
    contextManifestId = null, contextManifestHash = null, contextSnapshotHash = null,
    contextManifestRef = null, conversationHash = null, conversationSnapshot = null,
    completedToolCallIds = [], toolInvocationRefs = [], toolCallInvocations = [], toolResults = [],
    settledModelRequestIds = [], unsettledRequestIds = [], pendingToolInvocationIds = [],
    pendingAction = null, actionSnapshotId = null, actionHash = null, responseHash = null,
    budgetSnapshot = {}, deadlineAt = null, engineBuildHash = null, phase = null,
  }) {
    const createdAt = nowIso();
    let snapshotJson = null;
    let snapshotHash = null;
    let effectiveConversationHash = conversationHash ?? null;
    if (conversationSnapshot !== null && conversationSnapshot !== undefined) {
      snapshotJson = JSON.stringify(conversationSnapshot);
      if (Buffer.byteLength(snapshotJson, 'utf8') > MAX_CONVERSATION_SNAPSHOT_BYTES) {
        throw new Error('Conversation Snapshot 超过上限，拒绝静默截断');
      }
      snapshotHash = sha256(snapshotJson);
      if (effectiveConversationHash && effectiveConversationHash !== snapshotHash) {
        throw new Error('Conversation Hash 与实际 Snapshot 不一致');
      }
      effectiveConversationHash = snapshotHash;
    }
    let pendingActionJson = null;
    let pendingActionHash = null;
    let pendingActionTurn = null;
    if (pendingAction) {
      pendingActionJson = canonicalJson(pendingAction);
      pendingActionHash = sha256(pendingActionJson);
      pendingActionTurn = Number.isInteger(pendingAction.turn) ? pendingAction.turn : turn;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO agent_checkpoint
        (checkpoint_id, schema_version, session_id, run_id, agent_principal_id, membership_id, committee_id, work_id,
         turn, state, context_manifest_id, context_manifest_hash, context_snapshot_hash,
         conversation_hash, conversation_snapshot_json, snapshot_hash,
         completed_tool_ids_json, tool_invocation_refs_json, tool_call_invocations_json, tool_results_json,
         settled_model_request_ids_json, unsettled_model_request_ids_json, pending_tool_invocation_ids_json,
         pending_action_json, pending_action_hash, pending_action_turn, action_snapshot_id, action_hash, response_hash,
         budget_json, deadline_at, engine_build_hash, phase, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        checkpointId, AGENT_SESSION_SCHEMA_VERSION, sessionId, runId, agentPrincipalId, membershipId, committeeId, workId,
        turn, state, contextManifestId, contextManifestHash, contextSnapshotHash,
        effectiveConversationHash, snapshotJson, snapshotHash,
        JSON.stringify(completedToolCallIds), JSON.stringify(toolInvocationRefs), JSON.stringify(toolCallInvocations), JSON.stringify(toolResults),
        JSON.stringify(settledModelRequestIds), JSON.stringify(unsettledRequestIds), JSON.stringify(pendingToolInvocationIds),
        pendingActionJson, pendingActionHash, pendingActionTurn, actionSnapshotId, actionHash, responseHash,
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
      agentPrincipalId: row.agent_principal_id, membershipId: row.membership_id,
      committeeId: row.committee_id, workId: row.work_id,
      turn: row.turn, state: row.state,
      contextManifestId: row.context_manifest_id, contextManifestHash: row.context_manifest_hash,
      contextSnapshotHash: row.context_snapshot_hash, contextManifestRef: row.context_manifest_ref,
      conversationHash: row.conversation_hash,
      conversationSnapshot: row.conversation_snapshot_json ? JSON.parse(row.conversation_snapshot_json) : null,
      snapshotHash: row.snapshot_hash ?? null,
      completedToolCallIds: JSON.parse(row.completed_tool_ids_json),
      toolInvocationRefs: JSON.parse(row.tool_invocation_refs_json ?? '[]'),
      toolCallInvocations: JSON.parse(row.tool_call_invocations_json ?? '[]'),
      toolResults: JSON.parse(row.tool_results_json ?? '[]'),
      settledModelRequestIds: JSON.parse(row.settled_model_request_ids_json),
      unsettledRequestIds: JSON.parse(row.unsettled_model_request_ids_json ?? '[]'),
      pendingToolInvocationIds: JSON.parse(row.pending_tool_invocation_ids_json ?? '[]'),
      pendingAction: row.pending_action_json ? JSON.parse(row.pending_action_json) : null,
      pendingActionHash: row.pending_action_hash ?? null,
      pendingActionTurn: row.pending_action_turn ?? null,
      actionSnapshotId: row.action_snapshot_id ?? null,
      actionHash: row.action_hash ?? null,
      responseHash: row.response_hash ?? null,
      budgetSnapshot: JSON.parse(row.budget_json), deadlineAt: row.deadline_at,
      engineBuildHash: row.engine_build_hash, phase: row.phase, createdAt: row.created_at,
    };
  }

  /** 深度关系、内容 Hash 与引用一致性校验（只读；畸形 JSON 返回稳定问题，不抛出）。 */
  function checkDetailedRelationships(scope = null) {
    const scoped = scope && typeof scope === 'object'
      && (scope.principalId !== undefined || scope.committeeId !== undefined || Array.isArray(scope.sessionIds));
    const problems = [];
    const where = [];
    const params = [];
    if (scoped && scope.principalId !== undefined) { where.push('agent_principal_id = ?'); params.push(scope.principalId); }
    if (scoped && scope.committeeId !== undefined) { where.push('committee_id = ?'); params.push(scope.committeeId); }
    if (scoped && Array.isArray(scope.sessionIds)) {
      if (scope.sessionIds.length === 0) return problems;
      where.push(`session_id IN (${scope.sessionIds.map(() => '?').join(',')})`);
      params.push(...scope.sessionIds);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sessions = db.prepare(`SELECT * FROM agent_session ${clause}`).all(...params);
    const ids = sessions.map((r) => r.session_id);
    const sessionById = new Map(sessions.map((s) => [s.session_id, s]));
    const inIds = ids.length ? `(${ids.map(() => '?').join(',')})` : '(NULL)';
    const checkpoints = db.prepare(`SELECT * FROM agent_checkpoint WHERE session_id IN ${inIds}`).all(...ids);
    const cpById = new Map(checkpoints.map((c) => [c.checkpoint_id, c]));
    const actions = db.prepare(`SELECT * FROM agent_action_snapshot WHERE session_id IN ${inIds}`).all(...ids);
    const actById = new Map(actions.map((a) => [a.snapshot_id, a]));
    const turns = db.prepare(`SELECT * FROM agent_model_turn WHERE session_id IN ${inIds}`).all(...ids);
    const events = db.prepare(`SELECT session_id, sequence FROM agent_event WHERE session_id IN ${inIds} ORDER BY session_id, sequence`).all(...ids);
    const push = (type, sid) => problems.push({ type, sessionIds: [sid] });
    const isSha256 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
    const safeJsonParse = (text) => {
      try { return { ok: true, value: JSON.parse(text) }; }
      catch { return { ok: false, value: null }; }
    };

    // A：Session ↔ Checkpoint 引用归属（latest checkpoint 不可跨 Session/Principal/Committee/Run）
    for (const s of sessions) {
      if (!s.last_checkpoint_id) continue;
      const cp = cpById.get(s.last_checkpoint_id);
      if (!cp) { push('MISSING_CHECKPOINT', s.session_id); continue; }
      if (cp.session_id !== s.session_id) push('CHECKPOINT_CROSS_SESSION', s.session_id);
      if (cp.agent_principal_id && cp.agent_principal_id !== s.agent_principal_id) push('CHECKPOINT_PRINCIPAL_MISMATCH', s.session_id);
      if (cp.committee_id && cp.committee_id !== s.committee_id) push('CHECKPOINT_COMMITTEE_MISMATCH', s.session_id);
      if (s.current_run_id && cp.run_id && cp.run_id !== s.current_run_id) push('CHECKPOINT_RUN_MISMATCH', s.session_id);
    }

    // B/C：每个 Checkpoint 的内容 Hash、引用字段与 Action Snapshot 全字段绑定
    for (const cp of checkpoints) {
      const sid = cp.session_id;
      const s = sessionById.get(sid);
      if (s) {
        if (cp.agent_principal_id && cp.agent_principal_id !== s.agent_principal_id) push('CHECKPOINT_PRINCIPAL_MISMATCH', sid);
        if (cp.committee_id && cp.committee_id !== s.committee_id) push('CHECKPOINT_COMMITTEE_MISMATCH', sid);
        if (s.current_run_id && cp.run_id && cp.run_id !== s.current_run_id) push('CHECKPOINT_RUN_MISMATCH', sid);
      }
      if (!cp.engine_build_hash) push('CHECKPOINT_ENGINE_BUILD_MISSING', sid);

      const hasContent = typeof cp.conversation_snapshot_json === 'string' && cp.conversation_snapshot_json !== '';
      const hasConvHash = typeof cp.conversation_hash === 'string' && cp.conversation_hash !== '';
      const hasSnapHash = typeof cp.snapshot_hash === 'string' && cp.snapshot_hash !== '';
      let actual = null;
      if (hasContent) {
        const parsed = safeJsonParse(cp.conversation_snapshot_json);
        if (!parsed.ok) push('CONVERSATION_SNAPSHOT_INVALID_JSON', sid);
        else {
          if (!Array.isArray(parsed.value)) push('CONVERSATION_SNAPSHOT_INVALID_STRUCTURE', sid);
          actual = sha256(JSON.stringify(parsed.value));
        }
      }
      if (hasConvHash && !isSha256(cp.conversation_hash)) push('CONVERSATION_HASH_INVALID', sid);
      if (hasSnapHash && !isSha256(cp.snapshot_hash)) push('SNAPSHOT_HASH_INVALID', sid);
      if (hasContent) {
        if (!hasConvHash) push('CONVERSATION_HASH_MISSING', sid);
        else if (isSha256(cp.conversation_hash) && actual && cp.conversation_hash !== actual) push('CONVERSATION_HASH_MISMATCH', sid);
        if (!hasSnapHash) push('SNAPSHOT_HASH_MISSING', sid);
        else if (isSha256(cp.snapshot_hash) && actual && cp.snapshot_hash !== actual) push('SNAPSHOT_HASH_MISMATCH', sid);
      } else {
        if (hasConvHash) push('CONVERSATION_SNAPSHOT_MISSING', sid);
        if (hasSnapHash) push('SNAPSHOT_MISSING', sid);
        if (!hasConvHash && !hasSnapHash && (cp.action_snapshot_id || cp.pending_action_json) && Number(cp.schema_version) >= 3) {
          push('CHECKPOINT_SNAPSHOT_MISSING', sid);
        }
      }

      let pendingAction = null;
      if (cp.pending_action_json) {
        const parsed = safeJsonParse(cp.pending_action_json);
        if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') push('PENDING_ACTION_INVALID_JSON', sid);
        else {
          pendingAction = parsed.value;
          if (cp.pending_action_turn !== null && cp.pending_action_turn !== undefined
            && pendingAction.turn !== null && pendingAction.turn !== undefined
            && Number(pendingAction.turn) !== Number(cp.pending_action_turn)) push('PENDING_ACTION_TURN_MISMATCH', sid);
          const storedPendingHash = cp.pending_action_hash;
          if (!storedPendingHash) push('PENDING_ACTION_HASH_MISSING', sid);
          else if (!isSha256(storedPendingHash)) push('PENDING_ACTION_HASH_INVALID', sid);
          else {
            let recomputedPending = null;
            try { recomputedPending = sha256(canonicalJson(pendingAction)); } catch { recomputedPending = null; }
            if (!recomputedPending) push('PENDING_ACTION_INVALID_JSON', sid);
            else if (storedPendingHash !== recomputedPending) push('PENDING_ACTION_HASH_MISMATCH', sid);
          }
        }
      }
      if ((cp.pending_action_json || cp.action_snapshot_id)) {
        if (!cp.action_hash) push('ACTION_HASH_MISSING', sid);
        else if (!isSha256(cp.action_hash)) push('ACTION_HASH_INVALID', sid);
        if (!cp.response_hash) push('RESPONSE_HASH_MISSING', sid);
        else if (!isSha256(cp.response_hash)) push('RESPONSE_HASH_INVALID', sid);
      }
      if (pendingAction && !cp.action_snapshot_id) push('CHECKPOINT_ACTION_SNAPSHOT_MISSING', sid);
      if (cp.action_snapshot_id) {
        const act = actById.get(cp.action_snapshot_id);
        if (!act) push('MISSING_ACTION_SNAPSHOT', sid);
        else {
          if (act.session_id !== cp.session_id || act.run_id !== cp.run_id) push('ACTION_SNAPSHOT_REFERENCE_MISMATCH', sid);
          if (pendingAction?.requestId && act.request_id !== pendingAction.requestId) push('ACTION_SNAPSHOT_REQUEST_MISMATCH', sid);
          if (cp.action_hash && act.action_hash !== cp.action_hash) push('ACTION_SNAPSHOT_HASH_MISMATCH', sid);
          if (cp.response_hash && act.response_hash !== cp.response_hash) push('ACTION_SNAPSHOT_RESPONSE_MISMATCH', sid);
          if (pendingAction?.turn !== undefined && pendingAction?.turn !== null && Number(act.turn) !== Number(pendingAction.turn)) push('ACTION_SNAPSHOT_TURN_MISMATCH', sid);
          if (cp.pending_action_turn !== null && cp.pending_action_turn !== undefined && Number(act.turn) !== Number(cp.pending_action_turn)) push('ACTION_SNAPSHOT_TURN_MISMATCH', sid);
          if (cp.engine_build_hash && act.engine_build_hash && act.engine_build_hash !== cp.engine_build_hash) push('ACTION_SNAPSHOT_BUILD_MISMATCH', sid);
          const actionParsed = safeJsonParse(act.action_json);
          if (!actionParsed.ok || !actionParsed.value || typeof actionParsed.value !== 'object') {
            push('ACTION_SNAPSHOT_INVALID_JSON', sid);
          } else {
            let recomputed = null;
            try { recomputed = sha256(canonicalJson(actionParsed.value)); } catch { recomputed = null; }
            if (!recomputed) push('ACTION_SNAPSHOT_INVALID_JSON', sid);
            else if (act.action_hash !== recomputed) push('ACTION_SNAPSHOT_CONTENT_MISMATCH', sid);
            if (act.action_type && actionParsed.value.type && act.action_type !== actionParsed.value.type) push('ACTION_SNAPSHOT_TYPE_MISMATCH', sid);
            if (pendingAction?.actionHash && actionParsed.value && pendingAction.actionHash !== recomputed) push('ACTION_SNAPSHOT_CONTENT_MISMATCH', sid);
          }
        }
      }
    }

    // D：Model Turn ↔ Action Snapshot（必需引用不能通过 null/空字符串绕过）
    const requiredSnapshotStates = new Set(['action_persisted', 'action_applied']);
    for (const t of turns) {
      const sid = t.session_id;
      const hasSnapshotRef = typeof t.action_snapshot_id === 'string' && t.action_snapshot_id !== '';
      if (requiredSnapshotStates.has(t.state) && !hasSnapshotRef) {
        push('TURN_REQUIRED_ACTION_SNAPSHOT_MISSING', sid);
        continue;
      }
      if (!hasSnapshotRef) continue;
      const act = actById.get(t.action_snapshot_id);
      if (!act) { push('MISSING_TURN_ACTION_SNAPSHOT', sid); continue; }
      if (act.session_id !== t.session_id || (act.run_id ?? null) !== (t.run_id ?? null)
        || Number(act.turn) !== Number(t.turn) || act.request_id !== t.request_id
        || (t.action_hash && act.action_hash !== t.action_hash)
        || (t.response_hash && act.response_hash !== t.response_hash)
        || (t.engine_build_hash && act.engine_build_hash && act.engine_build_hash !== t.engine_build_hash)) {
        push('TURN_ACTION_SNAPSHOT_MISMATCH', sid);
      }
      if (requiredSnapshotStates.has(t.state)) {
        if (!t.action_hash) push('TURN_ACTION_HASH_MISSING', sid);
        if (!t.response_hash) push('TURN_RESPONSE_HASH_MISSING', sid);
      }
    }

    // E：Event Sequence 连续性
    const bySession = new Map();
    for (const e of events) {
      if (!bySession.has(e.session_id)) bySession.set(e.session_id, []);
      bySession.get(e.session_id).push(e.sequence);
    }
    for (const [sid, seqs] of bySession) {
      let broken = false;
      for (let i = 1; i < seqs.length; i += 1) {
        if (Number(seqs[i]) !== Number(seqs[i - 1]) + 1) { broken = true; break; }
      }
      if (seqs.length && Number(seqs[0]) !== 1) broken = true;
      if (broken) push('EVENT_SEQUENCE_GAP_OR_DUPLICATE', sid);
    }
    return problems;
  }

  function checkIntegrity(scope = null) {
    const scoped = scope && typeof scope === 'object'
      && (scope.principalId !== undefined || scope.committeeId !== undefined || Array.isArray(scope.sessionIds));
    const problems = [];
    const where = [];
    const params = [];
    if (scoped && scope.principalId !== undefined) { where.push('agent_principal_id = ?'); params.push(scope.principalId); }
    if (scoped && scope.committeeId !== undefined) { where.push('committee_id = ?'); params.push(scope.committeeId); }
    if (scoped && Array.isArray(scope.sessionIds)) {
      if (scope.sessionIds.length === 0) {
        return {
          scope: 'scoped', ok: true, status: 'ok', unavailable: false, problems,
          schemaVersion: AGENT_SESSION_SCHEMA_VERSION,
          sessionCount: 0, eventCount: 0, checkpointCount: 0, actionSnapshotCount: 0, modelTurnCount: 0,
        };
      }
      where.push(`session_id IN (${scope.sessionIds.map(() => '?').join(',')})`);
      params.push(...scope.sessionIds);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    let sessions, events, checkpoints, actions, turns;
    const cpIds = new Set();
    const actIds = new Set();
    try {
      sessions = db.prepare(`SELECT * FROM agent_session ${clause}`).all(...params).map((row) => ({
        sessionId: row.session_id, agentPrincipalId: row.agent_principal_id, committeeId: row.committee_id,
        lastCheckpointId: row.last_checkpoint_id,
      }));
      const ids = new Set(sessions.map((r) => r.sessionId));
      const idList = [...ids];
      const inIds = idList.length > 0 ? `(${idList.map(() => '?').join(',')})` : '(NULL)';
      events = db.prepare(`SELECT session_id, sequence FROM agent_event WHERE session_id IN ${inIds}`).all(...idList);
      checkpoints = db.prepare(`SELECT * FROM agent_checkpoint WHERE session_id IN ${inIds}`).all(...idList);
      for (const cp of checkpoints) cpIds.add(cp.checkpoint_id);
      actions = idList.length > 0
        ? db.prepare(`SELECT * FROM agent_action_snapshot WHERE session_id IN ${inIds}`).all(...idList)
        : [];
      for (const a of actions) actIds.add(a.snapshot_id);
      turns = idList.length > 0
        ? db.prepare(`SELECT * FROM agent_model_turn WHERE session_id IN ${inIds}`).all(...idList)
        : [];
    } catch (error) {
      return {
        scope: scoped ? 'scoped' : 'global', ok: null, status: 'unavailable', unavailable: true,
        reasons: [error?.code ?? 'AGENT_SESSION_INTEGRITY_UNAVAILABLE'], problems: [],
        schemaVersion: AGENT_SESSION_SCHEMA_VERSION,
        sessionCount: null, eventCount: null, checkpointCount: null, actionSnapshotCount: null, modelTurnCount: null,
      };
    }
    const orphans = sessions.filter((s) => s.lastCheckpointId && !cpIds.has(s.lastCheckpointId));
    if (orphans.length > 0) problems.push({ type: 'MISSING_CHECKPOINT', sessionIds: orphans.map((r) => r.sessionId) });
    const seqSeen = new Set();
    let dupCount = 0;
    for (const e of events) {
      const key = `${e.session_id}:${e.sequence}`;
      if (seqSeen.has(key)) dupCount += 1;
      seqSeen.add(key);
    }
    if (dupCount > 0) problems.push({ type: 'DUPLICATE_SEQUENCE', count: dupCount });
    const badSnapshot = checkpoints.filter((cp) => cp.snapshot_hash && cp.conversation_hash && cp.snapshot_hash !== cp.conversation_hash);
    if (badSnapshot.length > 0) problems.push({ type: 'SNAPSHOT_HASH_MISMATCH', count: badSnapshot.length });
    const badAction = checkpoints.filter((cp) => cp.action_snapshot_id && !actIds.has(cp.action_snapshot_id));
    if (badAction.length > 0) problems.push({ type: 'MISSING_ACTION_SNAPSHOT', count: badAction.length });
    const badTurnAction = turns.filter((t) => t.action_snapshot_id && !actIds.has(t.action_snapshot_id));
    if (badTurnAction.length > 0) problems.push({ type: 'MISSING_TURN_ACTION_SNAPSHOT', count: badTurnAction.length });
    try {
      problems.push(...checkDetailedRelationships(scope));
    } catch {
      problems.push({ type: 'INTEGRITY_RELATION_CHECK_FAILED' });
    }
    return {
      scope: scoped ? 'scoped' : 'global', ok: problems.length === 0, status: 'ok', unavailable: false, problems,
      schemaVersion: AGENT_SESSION_SCHEMA_VERSION,
      sessionCount: sessions.length, eventCount: events.length, checkpointCount: checkpoints.length,
      actionSnapshotCount: actions.length, modelTurnCount: turns.length,
    };
  }

  function close() { db.close(); }
  return {
    schemaVersion: AGENT_SESSION_SCHEMA_VERSION,
    upsertSession, getSession, listSessions,
    appendEvent, listEvents,
    saveActionSnapshot, getActionSnapshot, getActionSnapshotById,
    upsertModelTurn, getModelTurn, listModelTurns,
    saveCheckpoint, getCheckpoint, latestCheckpoint,
    checkIntegrity, checkDetailedRelationships, close,
    __rawDatabaseForTests: db,
  };
}

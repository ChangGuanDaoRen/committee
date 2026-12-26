// Tool Execution Journal（POC-03）。
//
// 只追加事件 + 可重建投影，与 Org Event Store 完全分离（独立 SQLite 文件）。
// 提供：追加事件、按 invocationId 查询、重建投影、一致性检查、备份。

import crypto from 'node:crypto';
import { openDatabase } from '../persistence/database-adapter.mjs';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import {
  JOURNAL_SCHEMA_SQL, JOURNAL_SCHEMA_VERSION, JOURNAL_EVENT_TYPES,
} from './tool-journal-schema.mjs';

export class JournalError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = 'JournalError';
    this.code = code;
    Object.assign(this, details);
  }
}

function nowIso() { return new Date().toISOString(); }

function hashOf(value) {
  return crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/**
 * 打开执行日志。
 * @param {object} options { file }
 */
export function openToolJournal({ file, busyTimeoutMs = 5000 } = {}) {
  const db = openDatabase(file, { busyTimeoutMs });

  db.exec(JOURNAL_SCHEMA_SQL);

  // 只追加保护
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_tool_journal_no_update
    BEFORE UPDATE ON tool_journal_event
    BEGIN
      SELECT RAISE(ABORT, 'JOURNAL_APPEND_ONLY: tool_journal_event 不允许 UPDATE');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_tool_journal_no_delete
    BEFORE DELETE ON tool_journal_event
    BEGIN
      SELECT RAISE(ABORT, 'JOURNAL_APPEND_ONLY: tool_journal_event 不允许 DELETE');
    END;
  `);

  /** 测试用故障注入：非 null 时 appendEvents 直接抛出。生产代码不要设置。 */
  let failNextAppends = null;

  function appendEvents(inputs) {
    if (failNextAppends) {
      const err = new Error(failNextAppends);
      err.code = 'JOURNAL_INJECTED_FAILURE';
      throw err;
    }
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new JournalError('JOURNAL_INVALID_INPUT', 'appendEvents 需要非空数组');
    }
    const normalized = inputs.map((input) => {
      const { invocationId, eventType, payload } = input ?? {};
      if (typeof invocationId !== 'string' || invocationId === '') {
        throw new JournalError('JOURNAL_INVALID_INPUT', 'invocationId 必填');
      }
      if (!JOURNAL_EVENT_TYPES.includes(eventType)) {
        throw new JournalError('JOURNAL_UNKNOWN_EVENT_TYPE', `未知日志事件类型：${String(eventType)}`);
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new JournalError('JOURNAL_INVALID_INPUT', 'payload 必须是对象');
      }
      return {
        eventId: input.eventId ?? `jevt-${crypto.randomBytes(8).toString('hex')}`,
        invocationId,
        eventType,
        payload,
      };
    });

    return db.transaction(() => {
      const events = [];
      const at = nowIso();
      for (const item of normalized) {
        const payloadJson = canonicalJson(item.payload);
        const payloadHash = hashOf(item.payload);
        db.run(
          `INSERT INTO tool_journal_event
             (event_id, invocation_id, event_type, schema_version, occurred_at, payload_json, payload_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          item.eventId, item.invocationId, item.eventType, JOURNAL_SCHEMA_VERSION, at,
          payloadJson, payloadHash,
        );
        const event = { ...item, schemaVersion: JOURNAL_SCHEMA_VERSION, occurredAt: at, payloadHash };
        events.push(event);
        applyToProjection(db, event, at);
      }
      return { events };
    });
  }

  function appendEvent(input) {
    return appendEvents([input]).events[0];
  }

  function readAllEvents() {
    return db.all('SELECT * FROM tool_journal_event ORDER BY journal_seq ASC').map((row) => ({
      journalSeq: row.journal_seq,
      eventId: row.event_id,
      invocationId: row.invocation_id,
      eventType: row.event_type,
      schemaVersion: row.schema_version,
      occurredAt: row.occurred_at,
      payload: JSON.parse(row.payload_json),
      payloadHash: row.payload_hash,
    }));
  }

  function getInvocation(invocationId) {
    const row = db.get('SELECT * FROM tool_journal_invocation WHERE invocation_id = ?', invocationId);
    return row ? rowToInvocation(row) : null;
  }

  function listInvocations({ status = null, limit = 100 } = {}) {
    const rows = status
      ? db.all('SELECT * FROM tool_journal_invocation WHERE status = ? ORDER BY created_at ASC LIMIT ?', status, limit)
      : db.all('SELECT * FROM tool_journal_invocation ORDER BY created_at ASC LIMIT ?', limit);
    return rows.map(rowToInvocation);
  }

  /** 完整读取全部 Invocation（无分页截断）；供 Evidence / Recovery 使用。 */
  function listAllInvocations() {
    return db.all('SELECT * FROM tool_journal_invocation ORDER BY created_at ASC, rowid ASC').map(rowToInvocation);
  }

  function rebuildProjection() {
    return db.transaction(() => {
      db.exec('DELETE FROM tool_journal_invocation');
      db.exec('DELETE FROM tool_journal_state');
      const events = readAllEvents();
      for (const event of events) applyToProjection(db, event, event.occurredAt);
      db.run(
        `INSERT OR REPLACE INTO tool_journal_state (name, last_event_id, rebuilt_at) VALUES ('journal', ?, ?)`,
        events.length > 0 ? events[events.length - 1].eventId : null, nowIso(),
      );
      return { applied: events.length };
    });
  }

  function checkIntegrity() {
    const integrity = db.integrityCheck();
    const foreignKeys = db.foreignKeyCheck();
    return { ok: integrity.ok && foreignKeys.length === 0, integrity, foreignKeys };
  }

  async function backupTo(target) {
    return db.backupTo(target);
  }

  function close() { db.close(); }

  return {
    file,
    journalSchemaVersion: JOURNAL_SCHEMA_VERSION,
    appendEvent,
    appendEvents,
    readAllEvents,
    getInvocation,
    listInvocations,
    listAllInvocations,
    rebuildProjection,
    checkIntegrity,
    backupTo,
    close,
    /** 测试辅助 */
    __rawDatabaseForTests: db,
    /** 测试用：让后续 appendEvents 持续抛出（传 null 恢复），验证「审计失败不得执行」。 */
    __failNextAppendForTests(message = 'injected journal failure') { failNextAppends = message; },
  };
}

function rowToInvocation(row) {
  // POC-12.9：损坏的结果 JSON 不得让读取整体抛出或伪装为空结果；显式标记 corrupt。
  let result = null; let resultCorrupt = false; let resultHash = null; let resultRef = null;
  if (row.result_json !== null && row.result_json !== undefined && row.result_json !== '') {
    try {
      result = JSON.parse(row.result_json);
      resultHash = hashOf(result);
      resultRef = `tool-result:${row.invocation_id}:${resultHash.slice(0, 16)}`;
    } catch {
      resultCorrupt = true;
    }
  }
  const resultState = row.status === 'succeeded'
    ? (resultCorrupt ? 'corrupt' : (row.result_json !== null && row.result_json !== undefined && row.result_json !== '' ? 'available' : 'missing'))
    : (row.status === 'outcome_unknown' ? 'unknown' : 'no_result');
  return {
    invocationId: row.invocation_id,
    principalId: row.principal_id,
    membershipId: row.membership_id,
    mandateIds: JSON.parse(row.mandate_ids_json ?? '[]'),
    action: row.action,
    toolId: row.tool_id,
    toolVersion: row.tool_version,
    riskLevel: row.risk_level,
    requestFingerprint: row.request_fingerprint,
    organizationRevision: row.organization_revision,
    policyVersion: row.policy_version,
    approvalId: row.approval_id,
    approvalStatus: row.approval_status,
    permitId: row.permit_id,
    permitConsumed: row.permit_consumed === 1,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    // POC-12.8/12.9：真实持久化结果的可重复计算 Hash / 唯一引用；不暴露原始正文。
    resultHash,
    resultRef,
    result,
    resultCorrupt,
    resultAvailable: row.status === 'succeeded' && resultState === 'available',
    resultState,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 把日志事件应用到投影。状态转换必须显式。 */
function applyToProjection(db, event, at) {
  const p = event.payload ?? {};
  const existing = db.get('SELECT * FROM tool_journal_invocation WHERE invocation_id = ?', event.invocationId);

  if (!existing) {
    db.run(
      `INSERT INTO tool_journal_invocation
         (invocation_id, principal_id, membership_id, mandate_ids_json, action, tool_id, tool_version,
          risk_level, request_fingerprint, organization_revision, policy_version, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      event.invocationId,
      p.principalId ?? null,
      p.membershipId ?? null,
      JSON.stringify(p.mandateIds ?? []),
      p.action ?? null,
      p.toolId ?? null,
      p.toolVersion ?? null,
      p.riskLevel ?? null,
      p.requestFingerprint ?? null,
      p.organizationRevision ?? null,
      p.policyVersion ?? null,
      'received',
      at, at,
    );
  }

  switch (event.eventType) {
    case 'InvocationReceived':
      // 首次插入已处理。
      // 若带有 mandateIds（组织门禁通过后补记），更新授权链摘要供审计追溯。
      if (Array.isArray(p.mandateIds) && p.mandateIds.length > 0) {
        db.run(
          'UPDATE tool_journal_invocation SET mandate_ids_json = ?, updated_at = ? WHERE invocation_id = ?',
          JSON.stringify(p.mandateIds), at, event.invocationId,
        );
      }
      break;
    case 'InvocationDenied':
      db.run(
        'UPDATE tool_journal_invocation SET status = ?, error_code = ?, updated_at = ? WHERE invocation_id = ?',
        'denied', p.reasonCodes?.[0] ?? 'DENIED', at, event.invocationId,
      );
      break;
    case 'ApprovalRequested':
      db.run(
        `UPDATE tool_journal_invocation SET status = 'approval_pending', approval_id = ?, approval_status = 'pending', updated_at = ?
         WHERE invocation_id = ?`,
        p.approvalId ?? null, at, event.invocationId,
      );
      break;
    case 'ApprovalGranted':
      db.run(
        `UPDATE tool_journal_invocation SET approval_status = 'approved', updated_at = ? WHERE invocation_id = ?`,
        at, event.invocationId,
      );
      break;
    case 'ApprovalRejected':
      db.run(
        `UPDATE tool_journal_invocation SET status = 'rejected', approval_status = 'rejected', updated_at = ?
         WHERE invocation_id = ?`,
        at, event.invocationId,
      );
      break;
    case 'PermitIssued':
      db.run(
        'UPDATE tool_journal_invocation SET permit_id = ?, updated_at = ? WHERE invocation_id = ?',
        p.permitId ?? null, at, event.invocationId,
      );
      break;
    case 'PermitConsumed':
      db.run(
        'UPDATE tool_journal_invocation SET permit_consumed = 1, updated_at = ? WHERE invocation_id = ?',
        at, event.invocationId,
      );
      break;
    case 'ExecutionStarted':
      db.run(
        `UPDATE tool_journal_invocation SET status = 'started', started_at = ?, updated_at = ?
         WHERE invocation_id = ?`,
        at, at, event.invocationId,
      );
      break;
    case 'ExecutionSucceeded':
      db.run(
        `UPDATE tool_journal_invocation SET status = 'succeeded', finished_at = ?, result_json = ?, updated_at = ?
         WHERE invocation_id = ?`,
        at, JSON.stringify(p.result ?? null), at, event.invocationId,
      );
      break;
    case 'ExecutionFailed':
      db.run(
        `UPDATE tool_journal_invocation SET status = 'failed', finished_at = ?, error_code = ?, updated_at = ?
         WHERE invocation_id = ?`,
        at, p.errorCode ?? 'EXECUTION_FAILED', at, event.invocationId,
      );
      break;
    case 'ExecutionOutcomeUnknown':
      db.run(
        `UPDATE tool_journal_invocation SET status = 'outcome_unknown', finished_at = ?, error_code = ?, updated_at = ?
         WHERE invocation_id = ?`,
        at, p.errorCode ?? 'EXECUTION_OUTCOME_UNKNOWN', at, event.invocationId,
      );
      break;
    default:
      throw new JournalError('JOURNAL_UNKNOWN_EVENT_TYPE', `投影不认识日志事件：${event.eventType}`);
  }
}

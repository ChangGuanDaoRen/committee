// 独立 Runtime Run Store（POC-04）。
//
// 为什么独立：Run 是「执行生命周期事实」，与组织事实（org.db）和工具副作用事实
// （tool-journal.db）语义不同、频率不同、重建成本不同。混在一起会让三类事实互相污染。
//
// 复用：物理机制（SQLite WAL、事务、原子写、canonical JSON）复用 POC-01 的实现，
// 但 schema、事件类型、投影、不变量全部独立，不共享 Run/Org 领域合同。
//
// 单机单 Writer：不做跨进程协调、不做分布式顺序。

import crypto from 'node:crypto';
import { openDatabase } from '../persistence/database-adapter.mjs';
import { canonicalJson } from '../persistence/canonical-json.mjs';
import {
  RUN_DB_SCHEMA_VERSION, RUN_EVENT_SCHEMA_VERSION, RUN_STREAM_ID,
  RUN_EVENT_TYPE_SET, OUTBOX_STATE_SET,
  runSchemaStatements, runAppendOnlyTriggers,
} from './run-store-schema.mjs';

export class RunStoreError extends Error {
  constructor(message, { code = 'RUN_STORE_ERROR', details = null, cause = null } = {}) {
    super(message);
    this.name = 'RunStoreError';
    this.code = code;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

const RUN_ERROR = Object.freeze({
  DB_SCHEMA_TOO_NEW: 'RUN_DB_SCHEMA_TOO_NEW',
  EVENT_TYPE_UNKNOWN: 'RUN_EVENT_TYPE_UNKNOWN',
  SEQUENCE_CONFLICT: 'RUN_SEQUENCE_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'RUN_IDEMPOTENCY_CONFLICT',
  RUN_NOT_FOUND: 'RUN_NOT_FOUND',
  OUTBOX_INVALID_STATE: 'RUN_OUTBOX_INVALID_STATE',
  INTEGRITY_FAILED: 'RUN_INTEGRITY_FAILED',
  ARTIFACT_NOT_FOUND: 'RUN_ARTIFACT_NOT_FOUND',
  INVALID_INPUT: 'RUN_INVALID_INPUT',
});

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function nowIso() { return new Date().toISOString(); }

/** 当前毫秒时间戳（Lease 计算用）。 */
function nowMs() { return Date.now(); }

/**
 * 打开 Runtime Run Store。
 *
 * @param {object} options
 * @param {string} options.file 数据库文件路径
 * @param {number} [options.busyTimeoutMs=5000]
 */
export function openRunStore({ file, busyTimeoutMs = 5000 } = {}) {
  if (typeof file !== 'string' || file === '') {
    throw new RunStoreError('Run Store 路径不能为空', { code: RUN_ERROR.INVALID_INPUT });
  }
  const db = openDatabase(file, { busyTimeoutMs });

  // ---- 版本检查 ----
  const versionRow = db.get('PRAGMA user_version');
  const existingVersion = Number(versionRow?.user_version ?? 0);
  if (existingVersion > RUN_DB_SCHEMA_VERSION) {
    db.close();
    throw new RunStoreError(
      `数据库版本 ${existingVersion} 高于本程序支持的 ${RUN_DB_SCHEMA_VERSION}，拒绝打开`,
      { code: RUN_ERROR.DB_SCHEMA_TOO_NEW, details: { existingVersion, supported: RUN_DB_SCHEMA_VERSION } },
    );
  }

  // ---- v1 → v2 迁移：补 Outbox 派发元数据列 ----
  // 老库（POC-04~08）的 run_outbox 只有基础列。CREATE TABLE IF NOT EXISTS
  // 不会补列，所以必须显式检查并 ALTER TABLE。
  if (existingVersion >= 1 && existingVersion < 2) {
    const existingCols = new Set(
      db.all('PRAGMA table_info(run_outbox)').map((r) => r.name),
    );
    const needed = [
      ['request_fingerprint', 'TEXT'],
      ['lease_until_ms', 'INTEGER'],
      ['claimed_by', 'TEXT'],
      ['claimed_at', 'TEXT'],
      ['container_id', 'TEXT'],
      ['worker_pid', 'TEXT'],
      ['dispatched_at', 'TEXT'],
      ['acknowledged_at', 'TEXT'],
    ];
    for (const [name, type] of needed) {
      if (!existingCols.has(name)) {
        db.exec(`ALTER TABLE run_outbox ADD COLUMN ${name} ${type}`);
      }
    }
  }

  // ---- 初始化（幂等）----
  db.transaction(() => {
    for (const sql of runSchemaStatements()) db.exec(sql);
    // v4 → v5 迁移：run_projection 持久化原始 Run Deadline 事实。
    // 历史 Run 缺失原始预算时必须保持 NULL（unavailable），不得猜测或放宽。
    const cols = new Set(db.all('PRAGMA table_info(run_projection)').map((r) => r.name));
    for (const [name, type] of [['original_max_wall_clock_ms', 'INTEGER'], ['original_deadline_at', 'INTEGER']]) {
      if (!cols.has(name)) db.exec(`ALTER TABLE run_projection ADD COLUMN ${name} ${type}`);
    }
    for (const sql of runAppendOnlyTriggers()) db.exec(sql);
    db.run(
      'INSERT INTO run_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
      'schema_version', String(RUN_DB_SCHEMA_VERSION),
    );
    db.run(
      'INSERT INTO run_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
      'event_schema_version', String(RUN_EVENT_SCHEMA_VERSION),
    );
    db.run(`PRAGMA user_version = ${RUN_DB_SCHEMA_VERSION}`);
  });

  /** 当前全局流序号。 */
  function currentStreamSequence() {
    const row = db.get('SELECT MAX(stream_sequence) AS maxSeq FROM run_event');
    return Number(row?.maxSeq ?? 0);
  }

  /** 某个 Run 的当前序号。 */
  function currentRunSequence(runId) {
    const row = db.get('SELECT MAX(run_sequence) AS maxSeq FROM run_event WHERE run_id = ?', runId);
    return Number(row?.maxSeq ?? 0);
  }

  /** 计算请求指纹：只覆盖内容，不覆盖时间与标识。 */
  function requestHashOf({ runId, eventType, payload, adapterId = null }) {
    return sha256(canonicalJson({ runId, eventType, payload, adapterId }));
  }

  /**
   * 追加一批事件（原子）。
   *
   * @param {Array} inputs 事件输入数组
   * @param {object} [options]
   * @param {number} [options.expectedStreamSequence] 乐观并发：不符即冲突
   */
  function appendEvents(inputs, { expectedStreamSequence = null } = {}) {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new RunStoreError('appendEvents 需要非空数组', { code: RUN_ERROR.INVALID_INPUT });
    }
    return db.transaction(() => appendEventsInTransaction(inputs, { expectedStreamSequence }));
  }

  /**
   * 在**调用方已开启的事务**内追加事件。
   *
   * 这是原子 Outbox 的基础：RunRequested 事件与 Outbox 行必须在同一事务里
   * 提交或回滚。拆成两次事务会留下「Run 已存在但 Outbox 缺失」的窗口——
   * 那种 Run 永远不会被派发，也永远不会到终态，成为僵尸。
   *
   * 注意：本函数不自开事务，必须在 db.transaction() 内调用。
   */
  function appendEventsInTransaction(inputs, { expectedStreamSequence = null } = {}) {
    {
      const actual = currentStreamSequence();
      if (expectedStreamSequence !== null && expectedStreamSequence !== actual) {
        throw new RunStoreError(
          `流版本冲突：期望 ${expectedStreamSequence}，实际 ${actual}`,
          { code: RUN_ERROR.SEQUENCE_CONFLICT, details: { expected: expectedStreamSequence, actual } },
        );
      }

      let streamSeq = actual;
      const perRunSeq = new Map();
      const applied = [];

      for (const input of inputs) {
        const { runId, eventType, payload = {}, adapterId = null, externalRunId = null, correlationId = null, idempotencyKey = null, occurredAt = null } = input ?? {};
        if (typeof runId !== 'string' || runId === '') {
          throw new RunStoreError('事件缺少 runId', { code: RUN_ERROR.INVALID_INPUT });
        }
        if (!RUN_EVENT_TYPE_SET.has(eventType)) {
          throw new RunStoreError(`未知 Run 事件类型：${String(eventType)}`, {
            code: RUN_ERROR.EVENT_TYPE_UNKNOWN, details: { eventType },
          });
        }

        const requestHash = requestHashOf({ runId, eventType, payload, adapterId });
        const eventId = input.eventId ?? `runev-${crypto.randomBytes(10).toString('hex')}`;

        // 幂等：同 scope+key 必须同内容
        if (idempotencyKey !== null) {
          const prior = db.get(
            'SELECT request_hash, event_id FROM run_idempotency WHERE scope = ? AND key = ?',
            'run_event', idempotencyKey,
          );
          if (prior) {
            if (prior.request_hash !== requestHash) {
              throw new RunStoreError(
                `幂等键冲突：${idempotencyKey} 已有不同内容`,
                { code: RUN_ERROR.IDEMPOTENCY_CONFLICT, details: { idempotencyKey } },
              );
            }
            applied.push({ eventId: prior.event_id, replayed: true });
            continue;
          }
        }

        streamSeq += 1;
        const runSeq = (perRunSeq.get(runId) ?? currentRunSequence(runId)) + 1;
        perRunSeq.set(runId, runSeq);
        const recordedAt = input.recordedAt ?? nowIso();

        db.run(
          `INSERT INTO run_event (
             event_id, schema_version, stream_id, stream_sequence, run_id, run_sequence,
             event_type, adapter_id, external_run_id, correlation_id,
             occurred_at, recorded_at, payload_json, request_hash, idempotency_key
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          eventId, RUN_EVENT_SCHEMA_VERSION, RUN_STREAM_ID, streamSeq, runId, runSeq,
          eventType, adapterId, externalRunId, correlationId,
          occurredAt ?? recordedAt, recordedAt, canonicalJson(payload), requestHash, idempotencyKey,
        );

        if (idempotencyKey !== null) {
          db.run(
            'INSERT INTO run_idempotency (scope, key, request_hash, event_id, created_at) VALUES (?, ?, ?, ?, ?)',
            'run_event', idempotencyKey, requestHash, eventId, recordedAt,
          );
        }

        // 投影同事务更新
        applyRunEventInPlace(db, {
          eventId, schemaVersion: RUN_EVENT_SCHEMA_VERSION, streamId: RUN_STREAM_ID,
          streamSequence: streamSeq, runId, runSequence: runSeq, eventType,
          adapterId, externalRunId, correlationId,
          occurredAt: occurredAt ?? recordedAt, recordedAt,
          payload,
        });

        applied.push({ eventId, runSequence: runSeq, streamSequence: streamSeq, replayed: false });
      }

      return { applied, streamSequence: streamSeq };
    }
  }

  function appendEvent(input, options) {
    return appendEvents([input], options).applied[0];
  }

  function readAllEvents() {
    return db.all('SELECT * FROM run_event ORDER BY stream_sequence ASC').map(rowToEvent);
  }

  function readRunEvents(runId, { afterSequence = 0 } = {}) {
    return db.all(
      'SELECT * FROM run_event WHERE run_id = ? AND run_sequence > ? ORDER BY run_sequence ASC',
      runId, afterSequence,
    ).map(rowToEvent);
  }

  function getRunByRequestId(requestId) {
    const row = db.get('SELECT * FROM run_projection WHERE request_id = ?', requestId);
    return row ? rowToRun(row) : null;
  }

  function getRun(runId) {
    const row = db.get('SELECT * FROM run_projection WHERE run_id = ?', runId);
    return row ? rowToRun(row) : null;
  }

  function listRuns({ principalId = null, status = null, limit = null } = {}) {
    const where = [];
    const params = [];
    if (principalId !== null) { where.push('principal_id = ?'); params.push(principalId); }
    if (status !== null) { where.push('status = ?'); params.push(status); }
    let sql = `SELECT * FROM run_projection ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC`;
    if (limit !== null && Number.isInteger(limit) && limit > 0) {
      sql += ' LIMIT ?';
      params.push(limit);
    }
    return db.all(sql, ...params).map(rowToRun);
  }

  /**
   * 读取某个 Run 的全部事件（按 run_sequence 升序）。
   *
   * Recovery 需要它来判断「是否派发过」「是否已确认」「是否已记 outcome_unknown」。
   */
  function listRunEvents(runId) {
    return db.all(
      'SELECT * FROM run_event WHERE run_id = ? ORDER BY run_sequence ASC',
      runId,
    ).map(rowToEvent);
  }

  // ---- Outbox ----

  /**
   * 原子提交：Run 事件 + Outbox 命令在同一事务。
   *
   * 这是 POC-09 的核心修复。POC-08 的 startRun 先 appendEvents（自带事务提交），
   * 再 putOutbox（另一事务），中间崩溃就留下「有 Run 无 Outbox」的僵尸 Run：
   * 永远不派发、永远不到终态、Recovery 也无从判断它该不该跑。
   *
   * 语义：
   * - 事件写失败 → 整体回滚，Outbox 不存在
   * - Outbox 写失败 → 整体回滚，事件不存在
   * - 两者同时成功 → 返回 { events, outbox }
   */
  function appendEventsWithOutbox(
    inputs,
    outboxInput,
    { expectedStreamSequence = null, admission = null } = {},
  ) {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new RunStoreError('appendEventsWithOutbox 需要非空事件数组', {
        code: RUN_ERROR.INVALID_INPUT,
      });
    }
    if (!outboxInput || typeof outboxInput.commandId !== 'string' || outboxInput.commandId === '') {
      throw new RunStoreError('appendEventsWithOutbox 需要 commandId', {
        code: RUN_ERROR.INVALID_INPUT,
      });
    }
    const state = outboxInput.state ?? 'pending';
    if (!OUTBOX_STATE_SET.has(state)) {
      throw new RunStoreError(`非法 Outbox 状态：${state}`, { code: RUN_ERROR.OUTBOX_INVALID_STATE });
    }

    return db.transaction(() => {
      const requested = inputs.find((e) => typeof e?.idempotencyKey === 'string');
      if (requested) {
        const prior = db.get(
          'SELECT e.run_id FROM run_idempotency i JOIN run_event e ON e.event_id = i.event_id WHERE i.scope = ? AND i.key = ?',
          'run_event', requested.idempotencyKey,
        );
        if (prior) {
          // POC-12.5：重复 Request ID 必须在事务内比较 Fingerprint，不同内容必须冲突而不是静默 Replay。
          const priorRun = db.get('SELECT run_id, request_fingerprint FROM run_projection WHERE run_id = ?', prior.run_id);
          const expectedFingerprint = outboxInput.requestFingerprint ?? null;
          const priorFingerprint = priorRun?.request_fingerprint ?? null;
          if (expectedFingerprint && priorFingerprint && expectedFingerprint !== priorFingerprint) {
            throw new RunStoreError(
              `runRequestId 冲突：${requested.idempotencyKey} 已用于不同请求内容`,
              {
                code: 'RUN_REQUEST_ID_CONFLICT',
                details: { idempotencyKey: requested.idempotencyKey, runId: prior.run_id },
              },
            );
          }
          return {
            events: { applied: [], streamSequence: currentStreamSequence() },
            outbox: null, replayRunId: prior.run_id, replay: true,
          };
        }
      }
      if (admission) {
        const max = Number(admission.maxConcurrentRuns);
        if (!Number.isInteger(max) || max < 1) throw new RunStoreError('Admission 上限非法', { code: RUN_ERROR.INVALID_INPUT });
        const active = db.get(
          `SELECT COUNT(*) AS n FROM run_projection WHERE status IN ('requested','queued','dispatching','accepted','running','waiting','cancelling','resuming')`,
        );
        if (Number(active.n) >= max) {
          throw new RunStoreError(`并发 Run 已达上限 ${max}`, { code: 'RUN_CONCURRENCY_LIMIT', details: { maxConcurrentRuns: max } });
        }
      }
      const events = appendEventsInTransaction(inputs, { expectedStreamSequence });
      putOutboxInTransaction({
        commandId: outboxInput.commandId,
        runId: outboxInput.runId,
        adapterId: outboxInput.adapterId,
        payload: outboxInput.payload ?? {},
        state,
        requestFingerprint: outboxInput.requestFingerprint ?? null,
        leaseMs: outboxInput.leaseMs ?? null,
      });
      return { events, outbox: getOutbox(outboxInput.commandId) };
    });
  }

  /** 在调用方事务内写 Outbox 行。 */
  function putOutboxInTransaction({
    commandId, runId, adapterId, payload, state = 'pending',
    requestFingerprint = null,
  }) {
    if (!OUTBOX_STATE_SET.has(state)) {
      throw new RunStoreError(`非法 Outbox 状态：${state}`, { code: RUN_ERROR.OUTBOX_INVALID_STATE });
    }
    const at = nowIso();
    db.run(
      `INSERT INTO run_outbox
       (command_id, run_id, adapter_id, payload_json, state, attempts,
        created_at, updated_at, request_fingerprint)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      commandId, runId, adapterId, canonicalJson(payload), state, at, at, requestFingerprint,
    );
  }

  /**
   * 原子认领一条待派发命令（Dispatcher 用）。
   *
   * 用条件 UPDATE + changes 检查实现「只有一方能认领」，
   * 不需要应用层锁，也不需要依赖读后写。
   *
   * @returns {object|null} 认领成功返回 Outbox 行；失败返回 null
   */
  function claimOutbox({ commandId, leaseMs = 60000, claimedBy = null } = {}) {
    const at = nowIso();
    const leaseUntilMs = nowMs() + leaseMs;
    const result = db.run(
      `UPDATE run_outbox
       SET state = 'claimed', attempts = attempts + 1, updated_at = ?,
           lease_until_ms = ?, claimed_by = ?, claimed_at = ?
       WHERE command_id = ? AND state IN ('pending', 'retryable')`,
      at, leaseUntilMs, claimedBy, at, commandId,
    );
    if (Number(result?.changes ?? 0) !== 1) return null;
    return getOutbox(commandId);
  }

  /** 认领下一条可派发命令（按创建时间 FIFO）。 */
  function claimNextOutbox({ leaseMs = 60000, claimedBy = null } = {}) {
    const candidate = db.get(
      `SELECT command_id FROM run_outbox
       WHERE state IN ('pending', 'retryable')
       ORDER BY created_at ASC, command_id ASC
       LIMIT 1`,
    );
    if (!candidate) return null;
    return claimOutbox({ commandId: candidate.command_id, leaseMs, claimedBy });
  }

  /** 更新派发状态（含容器/Worker 身份与错误）。 */
  function updateOutboxDispatch(commandId, {
    state, error = null, bumpAttempts = false,
    containerId = undefined, workerPid = undefined,
    dispatchedAt = undefined, acknowledgedAt = undefined,
    leaseUntilMs = undefined,
  } = {}) {
    if (!OUTBOX_STATE_SET.has(state)) {
      throw new RunStoreError(`非法 Outbox 状态：${state}`, { code: RUN_ERROR.OUTBOX_INVALID_STATE });
    }
    const at = nowIso();
    db.run(
      `UPDATE run_outbox
       SET state = ?, last_error = ?, attempts = attempts + ?, updated_at = ?,
           container_id = COALESCE(?, container_id),
           worker_pid = COALESCE(?, worker_pid),
           dispatched_at = COALESCE(?, dispatched_at),
           acknowledged_at = COALESCE(?, acknowledged_at),
           lease_until_ms = COALESCE(?, lease_until_ms)
       WHERE command_id = ?`,
      state, error, bumpAttempts ? 1 : 0, at,
      containerId ?? null, workerPid ?? null,
      dispatchedAt ?? null, acknowledgedAt ?? null, leaseUntilMs ?? null,
      commandId,
    );
    return getOutbox(commandId);
  }

  /** 列出 Lease 已过期的认领中命令（Recovery 用）。 */
  function listExpiredLeases({ atMs = nowMs() } = {}) {
    return db.all(
      `SELECT * FROM run_outbox
       WHERE state = 'claimed' AND lease_until_ms IS NOT NULL AND lease_until_ms < ?
       ORDER BY lease_until_ms ASC`,
      atMs,
    ).map(rowToOutbox);
  }

  function putOutbox({ commandId, runId, adapterId, payload, state = 'pending' }) {
    if (!OUTBOX_STATE_SET.has(state)) {
      throw new RunStoreError(`非法 Outbox 状态：${state}`, { code: RUN_ERROR.OUTBOX_INVALID_STATE });
    }
    const at = nowIso();
    db.run(
      `INSERT INTO run_outbox (command_id, run_id, adapter_id, payload_json, state, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      commandId, runId, adapterId, canonicalJson(payload), state, at, at,
    );
  }

  function updateOutboxState(commandId, state, { error = null, bumpAttempts = false } = {}) {
    if (!OUTBOX_STATE_SET.has(state)) {
      throw new RunStoreError(`非法 Outbox 状态：${state}`, { code: RUN_ERROR.OUTBOX_INVALID_STATE });
    }
    const at = nowIso();
    db.run(
      `UPDATE run_outbox SET state = ?, last_error = ?, attempts = attempts + ?, updated_at = ?
       WHERE command_id = ?`,
      state, error, bumpAttempts ? 1 : 0, at, commandId,
    );
    return getOutbox(commandId);
  }

  /** 条件状态转移：只有当前状态等于 from 时才更新（Dispatch 线性化点）。 */
  function transitionOutbox({ commandId, from, to, error = null, bumpAttempts = false, leaseUntilMs = null } = {}) {
    if (!OUTBOX_STATE_SET.has(to)) {
      throw new RunStoreError(`非法 Outbox 状态：${to}`, { code: RUN_ERROR.OUTBOX_INVALID_STATE });
    }
    const allowedFrom = Array.isArray(from) ? from : [from];
    if (!allowedFrom.every((st) => OUTBOX_STATE_SET.has(st))) {
      throw new RunStoreError(`非法 Outbox 源状态：${String(from)}`, { code: RUN_ERROR.OUTBOX_INVALID_STATE });
    }
    const at = nowIso();
    const placeholders = allowedFrom.map(() => '?').join(',');
    const result = db.run(
      `UPDATE run_outbox
       SET state = ?, last_error = COALESCE(?, last_error), attempts = attempts + ?, updated_at = ?,
           lease_until_ms = COALESCE(?, lease_until_ms)
       WHERE command_id = ? AND state IN (${placeholders})`,
      to, error, bumpAttempts ? 1 : 0, at, leaseUntilMs, commandId, ...allowedFrom,
    );
    if (Number(result?.changes ?? 0) !== 1) return null;
    return getOutbox(commandId);
  }

  function listOutboxForRun(runId) {
    return db.all('SELECT * FROM run_outbox WHERE run_id = ? ORDER BY created_at ASC', runId).map(rowToOutbox);
  }

  function getOutbox(commandId) {
    const row = db.get('SELECT * FROM run_outbox WHERE command_id = ?', commandId);
    return row ? rowToOutbox(row) : null;
  }

  function listOutbox({ state = null } = {}) {
    const sql = state === null
      ? 'SELECT * FROM run_outbox ORDER BY created_at ASC'
      : 'SELECT * FROM run_outbox WHERE state = ? ORDER BY created_at ASC';
    return (state === null ? db.all(sql) : db.all(sql, state)).map(rowToOutbox);
  }

  // ---- Supervisor 持久化观察状态（POC-12.3）----
  const OBSERVATION_COLUMNS = Object.freeze({
    adapterId: 'adapter_id', externalRunId: 'external_run_id', phase: 'phase',
    dispatchState: 'dispatch_state', eventCursor: 'event_cursor',
    lastObservedAt: 'last_observed_at', lastEventAt: 'last_event_at',
    worker: 'worker_json', activeModelRequests: 'active_model_requests_json',
    activeToolInvocations: 'active_tool_invocations_json', cancellationState: 'cancellation_state',
    terminationState: 'termination_state', outcomeUnknown: 'outcome_unknown',
  });
  function upsertObservation(runId, patch = {}) {
    const existing = getObservation(runId);
    const at = nowIso();
    if (!existing) {
      db.run(
        `INSERT INTO run_observation
         (run_id, adapter_id, external_run_id, phase, dispatch_state, event_cursor,
          last_observed_at, last_event_at, worker_json, active_model_requests_json,
          active_tool_invocations_json, cancellation_state, termination_state, outcome_unknown, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        runId, String(patch.adapterId ?? 'unknown'), patch.externalRunId ?? null,
        String(patch.phase ?? 'requested'), String(patch.dispatchState ?? 'pending'),
        Number(patch.eventCursor ?? 0), patch.lastObservedAt ?? null, patch.lastEventAt ?? null,
        patch.worker === undefined || patch.worker === null ? null : canonicalJson(patch.worker),
        canonicalJson(patch.activeModelRequests ?? []), canonicalJson(patch.activeToolInvocations ?? []),
        patch.cancellationState ?? null, patch.terminationState ?? null,
        patch.outcomeUnknown === true ? 1 : 0, at,
      );
      return getObservation(runId);
    }
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(OBSERVATION_COLUMNS)) {
      if (!(key in patch)) continue;
      sets.push(`${column} = ?`);
      const value = patch[key];
      if (key === 'worker' || key === 'activeModelRequests' || key === 'activeToolInvocations') {
        values.push(value === null || value === undefined ? null : canonicalJson(value));
      } else if (key === 'outcomeUnknown') values.push(value === true ? 1 : 0);
      else values.push(value ?? null);
    }
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      values.push(at, runId);
      db.run(`UPDATE run_observation SET ${sets.join(', ')} WHERE run_id = ?`, ...values);
    }
    return getObservation(runId);
  }
  function getObservation(runId) {
    const row = db.get('SELECT * FROM run_observation WHERE run_id = ?', runId);
    if (!row) return null;
    return {
      runId: row.run_id, adapterId: row.adapter_id, externalRunId: row.external_run_id,
      phase: row.phase, dispatchState: row.dispatch_state, eventCursor: row.event_cursor,
      lastObservedAt: row.last_observed_at, lastEventAt: row.last_event_at,
      worker: row.worker_json ? JSON.parse(row.worker_json) : null,
      activeModelRequests: JSON.parse(row.active_model_requests_json),
      activeToolInvocations: JSON.parse(row.active_tool_invocations_json),
      cancellationState: row.cancellation_state, terminationState: row.termination_state,
      outcomeUnknown: row.outcome_unknown === 1, updatedAt: row.updated_at,
    };
  }
  function listObservations({ phase = null } = {}) {
    const rows = phase === null
      ? db.all('SELECT * FROM run_observation ORDER BY updated_at ASC')
      : db.all('SELECT * FROM run_observation WHERE phase = ? ORDER BY updated_at ASC', phase);
    return rows.map((row) => ({
      runId: row.run_id, adapterId: row.adapter_id, externalRunId: row.external_run_id,
      phase: row.phase, dispatchState: row.dispatch_state, eventCursor: row.event_cursor,
      lastObservedAt: row.last_observed_at, lastEventAt: row.last_event_at,
      worker: row.worker_json ? JSON.parse(row.worker_json) : null,
      activeModelRequests: JSON.parse(row.active_model_requests_json),
      activeToolInvocations: JSON.parse(row.active_tool_invocations_json),
      cancellationState: row.cancellation_state, terminationState: row.termination_state,
      outcomeUnknown: row.outcome_unknown === 1, updatedAt: row.updated_at,
    }));
  }

  // ---- Artifact 元数据 ----
  function attachArtifact({ artifactId, runId, kind, mediaType, sha256: hash, size, storageRef, classification }) {
    db.run(
      `INSERT INTO run_artifact (artifact_id, run_id, kind, media_type, sha256, size, storage_ref, classification, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      artifactId, runId, kind, mediaType, hash, size, storageRef, classification, nowIso(),
    );
    return getArtifact(artifactId);
  }

  function getArtifact(artifactId) {
    const row = db.get('SELECT * FROM run_artifact WHERE artifact_id = ?', artifactId);
    return row ? rowToArtifact(row) : null;
  }

  function listArtifacts(runId) {
    return db.all('SELECT * FROM run_artifact WHERE run_id = ? ORDER BY created_at ASC', runId).map(rowToArtifact);
  }

  // ---- 重建与完整性 ----
  function rebuildProjection() {
    return db.transaction(() => {
      db.exec('DELETE FROM run_projection');
      const events = db.all('SELECT * FROM run_event ORDER BY stream_sequence ASC').map(rowToEvent);
      for (const event of events) applyRunEventInPlace(db, event);
      return { applied: events.length };
    });
  }

  function checkIntegrity() {
    const integrity = db.integrityCheck();
    const foreignKeys = db.foreignKeyCheck();
    // 每个 Run 的 sequence 必须从 1 连续
    const gaps = [];
    const rows = db.all(
      `SELECT run_id, run_sequence FROM run_event ORDER BY run_id ASC, run_sequence ASC`,
    );
    const seen = new Map();
    for (const row of rows) {
      const expected = (seen.get(row.run_id) ?? 0) + 1;
      if (Number(row.run_sequence) !== expected) {
        gaps.push({ runId: row.run_id, expected, actual: Number(row.run_sequence) });
      }
      seen.set(row.run_id, Number(row.run_sequence));
    }
    return { ok: integrity.ok && foreignKeys.length === 0 && gaps.length === 0, integrity, foreignKeys, gaps };
  }

  /** 投影与事件重放结果是否一致（不修改现有投影）。 */
  function verifyProjectionConsistency() {
    const current = new Map(db.all('SELECT * FROM run_projection').map((r) => [r.run_id, r]));
    const rebuilt = new Map();
    for (const event of db.all('SELECT * FROM run_event ORDER BY stream_sequence ASC').map(rowToEvent)) {
      applyRunEventToMap(rebuilt, event);
    }
    if (current.size !== rebuilt.size) {
      return { ok: false, reason: `投影数量不一致：现有 ${current.size}，重放 ${rebuilt.size}` };
    }
    for (const [runId, row] of rebuilt) {
      const existing = current.get(runId);
      if (!existing) return { ok: false, reason: `重放出现现有投影没有的 Run：${runId}` };
      const a = canonicalJson(stripVolatile(rowToRun(existing)));
      const b = canonicalJson(stripVolatile(rowToRun(row)));
      if (a !== b) return { ok: false, reason: `Run ${runId} 投影与重放不一致` };
    }
    return { ok: true };
  }

  async function backupTo(target) {
    return db.backupTo(target);
  }

  function close() { db.close(); }

  return {
    file,
    dbSchemaVersion: RUN_DB_SCHEMA_VERSION,
    eventSchemaVersion: RUN_EVENT_SCHEMA_VERSION,
    streamId: RUN_STREAM_ID,
    appendEvent,
    appendEvents,
    readAllEvents,
    readRunEvents,
    getRun,
    getRunByRequestId,
    listRuns,
    listRunEvents,
    putOutbox,
    appendEventsWithOutbox,
    claimOutbox,
    claimNextOutbox,
    transitionOutbox,
    listOutboxForRun,
    updateOutboxDispatch,
    listExpiredLeases,
    updateOutboxState,
    getOutbox,
    listOutbox,
    upsertObservation,
    getObservation,
    listObservations,
    attachArtifact,
    getArtifact,
    listArtifacts,
    rebuildProjection,
    checkIntegrity,
    verifyProjectionConsistency,
    currentStreamSequence,
    currentRunSequence,
    backupTo,
    close,
    /** 测试辅助 */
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
    streamSequence: Number(row.stream_sequence),
    runId: row.run_id,
    runSequence: Number(row.run_sequence),
    eventType: row.event_type,
    adapterId: row.adapter_id,
    externalRunId: row.external_run_id,
    correlationId: row.correlation_id,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    payload: JSON.parse(row.payload_json),
    requestHash: row.request_hash,
    idempotencyKey: row.idempotency_key,
  };
}

function rowToRun(row) {
  return {
    runId: row.run_id,
    principalId: row.principal_id,
    membershipId: row.membership_id,
    committeeId: row.committee_id,
    mandateIds: JSON.parse(row.mandate_ids_json),
    organizationRevision: Number(row.organization_revision),
    policyVersion: row.policy_version,
    adapterId: row.adapter_id,
    adapterVersion: row.adapter_version,
    runtimeIdentity: row.runtime_identity_json ? JSON.parse(row.runtime_identity_json) : null,
    externalRunId: row.external_run_id,
    externalSessionId: row.external_session_id,
    requestId: row.request_id,
    requestFingerprint: row.request_fingerprint,
    requestText: row.request_text,
    status: row.status,
    waitingReason: row.waiting_reason,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
    resultArtifactId: row.result_artifact_id,
    resultSummary: row.result_summary_json ? JSON.parse(row.result_summary_json) : null,
    usage: row.usage_json ? JSON.parse(row.usage_json) : null,
    errorCode: row.error_code,
    originalMaxWallClockMs: row.original_max_wall_clock_ms === null ? null : Number(row.original_max_wall_clock_ms),
    originalDeadlineAt: row.original_deadline_at === null ? null : Number(row.original_deadline_at),
    lastRunSequence: Number(row.last_run_sequence),
  };
}

function rowToOutbox(row) {
  return {
    commandId: row.command_id,
    runId: row.run_id,
    adapterId: row.adapter_id,
    payload: JSON.parse(row.payload_json),
    state: row.state,
    attempts: Number(row.attempts),
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    requestFingerprint: row.request_fingerprint ?? null,
    leaseUntilMs: row.lease_until_ms === null || row.lease_until_ms === undefined
      ? null : Number(row.lease_until_ms),
    claimedBy: row.claimed_by ?? null,
    claimedAt: row.claimed_at ?? null,
    containerId: row.container_id ?? null,
    workerPid: row.worker_pid ?? null,
    dispatchedAt: row.dispatched_at ?? null,
    acknowledgedAt: row.acknowledged_at ?? null,
  };
}

function rowToArtifact(row) {
  return {
    artifactId: row.artifact_id,
    runId: row.run_id,
    kind: row.kind,
    mediaType: row.media_type,
    sha256: row.sha256,
    size: Number(row.size),
    storageRef: row.storage_ref,
    classification: row.classification,
    createdAt: row.created_at,
  };
}

/** 比较投影时忽略「由事件派生但顺序无关」的字段。 */
function stripVolatile(run) {
  return run;
}

// ---------------------------------------------------------------------------
// 投影应用（内存 Map 版本，用于一致性校验）
// ---------------------------------------------------------------------------

function applyRunEventToMap(map, event) {
  const p = event.payload ?? {};
  const at = event.recordedAt;
  const runId = event.runId;
  const existing = map.get(runId);

  if (event.eventType === 'RunRequested') {
    map.set(runId, {
      run_id: runId,
      principal_id: p.principalId,
      membership_id: p.membershipId,
      committee_id: p.committeeId,
      mandate_ids_json: canonicalJson(p.mandateIds ?? []),
      organization_revision: p.organizationRevision,
      policy_version: p.policyVersion,
      adapter_id: p.adapterId,
      adapter_version: p.adapterVersion,
      runtime_identity_json: null,
      external_run_id: null,
      external_session_id: null,
      request_id: p.requestId,
      request_fingerprint: p.requestFingerprint,
      request_text: p.text ?? null,
      status: 'requested',
      waiting_reason: null,
      created_at: at,
      started_at: null,
      completed_at: null,
      updated_at: at,
      result_artifact_id: null,
      result_summary_json: null,
      usage_json: null,
      error_code: null,
      original_max_wall_clock_ms: p.originalMaxWallClockMs ?? null,
      original_deadline_at: p.originalDeadlineAt !== undefined ? p.originalDeadlineAt
        : (p.createdAtMs !== undefined && p.originalMaxWallClockMs !== undefined ? p.createdAtMs + p.originalMaxWallClockMs : null),
      last_run_sequence: event.runSequence,
    });
    return;
  }

  if (!existing) return; // 未知 Run 的事件：忽略（完整性检查会单独报）

  existing.last_run_sequence = event.runSequence;
  existing.updated_at = at;

  switch (event.eventType) {
    case 'RunQueued':
      existing.status = 'queued';
      break;
    case 'RunDispatchStarted':
      existing.status = 'dispatching';
      break;
    case 'RunAccepted':
      existing.status = 'accepted';
      existing.external_run_id = p.externalRunId ?? existing.external_run_id;
      existing.external_session_id = p.externalSessionId ?? existing.external_session_id;
      if (p.runtimeIdentity !== undefined) existing.runtime_identity_json = canonicalJson(p.runtimeIdentity);
      break;
    case 'RunStarted':
      existing.status = 'running';
      existing.started_at = existing.started_at ?? at;
      break;
    case 'RunProgressObserved':
      break; // 只记事件，不改状态
    case 'RunWaiting':
      existing.status = 'waiting';
      existing.waiting_reason = p.reason ?? null;
      break;
    case 'RunResumed':
      existing.status = 'running';
      existing.waiting_reason = null;
      break;
    case 'RunCancelRequested':
      existing.status = 'cancelling';
      break;
    case 'RunCancelConfirmed':
      existing.status = 'cancelled';
      existing.completed_at = at;
      break;
    case 'RunCompleted':
      existing.status = 'completed';
      existing.completed_at = at;
      existing.result_artifact_id = p.resultArtifactId ?? null;
      existing.result_summary_json = p.resultSummary ? canonicalJson(p.resultSummary) : null;
      existing.usage_json = p.usage ? canonicalJson(p.usage) : null;
      break;
    case 'RunFailed':
      existing.status = 'failed';
      existing.completed_at = at;
      existing.error_code = p.errorCode ?? 'RUN_FAILED';
      break;
    case 'RunCancelled':
      existing.status = 'cancelled';
      existing.completed_at = at;
      break;
    case 'RunOutcomeUnknown':
      existing.status = 'outcome_unknown';
      existing.error_code = p.errorCode ?? null;
      break;
    case 'RunReconciled':
      // 人工核实后的收敛：只改状态与错误码，不抹掉历史
      if (p.status) existing.status = p.status;
      existing.error_code = p.errorCode ?? existing.error_code;
      if (p.status === 'completed') existing.completed_at = at;
      break;
    case 'RunArtifactAttached':
      if (p.kind === 'result') existing.result_artifact_id = p.artifactId;
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// 投影应用（数据库版本）
// ---------------------------------------------------------------------------

function applyRunEventInPlace(db, event) {
  const p = event.payload ?? {};
  const at = event.recordedAt;
  const runId = event.runId;
  const existing = db.get('SELECT * FROM run_projection WHERE run_id = ?', runId);

  if (event.eventType === 'RunRequested') {
    db.run(
      `INSERT INTO run_projection (
         run_id, principal_id, membership_id, committee_id, mandate_ids_json,
         organization_revision, policy_version, adapter_id, adapter_version,
         request_id, request_fingerprint, request_text, status,
         created_at, updated_at, last_run_sequence, original_max_wall_clock_ms, original_deadline_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?)`,
      runId, p.principalId, p.membershipId, p.committeeId, canonicalJson(p.mandateIds ?? []),
      p.organizationRevision, p.policyVersion, p.adapterId, p.adapterVersion,
      p.requestId, p.requestFingerprint, p.text ?? null, at, at, event.runSequence,
      p.originalMaxWallClockMs ?? null,
      p.originalDeadlineAt !== undefined ? p.originalDeadlineAt : (p.createdAtMs !== undefined ? p.createdAtMs + p.originalMaxWallClockMs : null),
    );
    return;
  }

  if (!existing) return;

  const updates = { last_run_sequence: event.runSequence, updated_at: at };

  switch (event.eventType) {
    case 'RunQueued': updates.status = 'queued'; break;
    case 'RunDispatchStarted': updates.status = 'dispatching'; break;
    case 'RunAccepted':
      updates.status = 'accepted';
      if (p.externalRunId) updates.external_run_id = p.externalRunId;
      if (p.externalSessionId) updates.external_session_id = p.externalSessionId;
      if (p.runtimeIdentity !== undefined) updates.runtime_identity_json = canonicalJson(p.runtimeIdentity);
      break;
    case 'RunStarted':
      updates.status = 'running';
      if (!existing.started_at) updates.started_at = at;
      break;
    case 'RunProgressObserved': break;
    case 'RunWaiting':
      updates.status = 'waiting';
      updates.waiting_reason = p.reason ?? null;
      break;
    case 'RunResumed':
      updates.status = 'running';
      updates.waiting_reason = null;
      break;
    case 'RunCancelRequested': updates.status = 'cancelling'; break;
    case 'RunCancelConfirmed':
      updates.status = 'cancelled';
      updates.completed_at = at;
      break;
    case 'RunCompleted':
      updates.status = 'completed';
      updates.completed_at = at;
      updates.result_artifact_id = p.resultArtifactId ?? null;
      if (p.resultSummary) updates.result_summary_json = canonicalJson(p.resultSummary);
      if (p.usage) updates.usage_json = canonicalJson(p.usage);
      break;
    case 'RunFailed':
      updates.status = 'failed';
      updates.completed_at = at;
      updates.error_code = p.errorCode ?? 'RUN_FAILED';
      break;
    case 'RunCancelled':
      updates.status = 'cancelled';
      updates.completed_at = at;
      break;
    case 'RunOutcomeUnknown':
      updates.status = 'outcome_unknown';
      if (p.errorCode) updates.error_code = p.errorCode;
      break;
    case 'RunReconciled':
      if (p.status) updates.status = p.status;
      if (p.errorCode) updates.error_code = p.errorCode;
      if (p.status === 'completed') updates.completed_at = at;
      break;
    case 'RunArtifactAttached':
      if (p.kind === 'result') updates.result_artifact_id = p.artifactId;
      break;
    default: break;
  }

  const cols = Object.keys(updates);
  const sql = `UPDATE run_projection SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE run_id = ?`;
  db.run(sql, ...cols.map((c) => updates[c]), runId);
}

export { RUN_ERROR };

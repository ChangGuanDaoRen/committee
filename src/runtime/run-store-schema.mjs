// Runtime Run Store 的 schema 定义（POC-04）。
//
// 三类事实域严格分离：
//   org.db          —— 组织事实（Principal/Committee/Mandate...）
//   tool-journal.db —— 工具执行事实（副作用审计）
//   runtime.db      —— Run 运行事实（执行生命周期）
//
// 本文件只定义 runtime.db 的结构与版本。不引用 org 或 journal 的任何表。

/** 数据库结构版本。变更必须提升并写迁移。 */
export const RUN_DB_SCHEMA_VERSION = 5;

/** Run 事件结构版本。 */
export const RUN_EVENT_SCHEMA_VERSION = 1;

/** Runtime 只有一个全局流：单机单 Writer，不做实体级多流。 */
export const RUN_STREAM_ID = 'runtime';

/** Run 生命周期事件类型（只追加）。 */
export const RUN_EVENT_TYPES = Object.freeze([
  'RunRequested',
  'RunQueued',
  'RunDispatchStarted',
  'RunAccepted',
  'RunStarted',
  'RunProgressObserved',
  'RunWaiting',
  'RunResumed',
  'RunCancelRequested',
  'RunCancelConfirmed',
  'RunCompleted',
  'RunFailed',
  'RunCancelled',
  'RunOutcomeUnknown',
  'RunReconciled',
  'RunArtifactAttached',
]);

export const RUN_EVENT_TYPE_SET = new Set(RUN_EVENT_TYPES);

/** Outbox 状态。 */
/**
 * Outbox 状态机（POC-09）。
 *
 * pending    → 待派发
 * claimed    → Dispatcher 已认领（带 Lease）
 * dispatching→ 正在启动 Worker/容器
 * delivered  → Worker 已确认启动
 * acknowledged → 已有终态事件落库
 * retryable  → 明确可安全重试
 * blocked    → 明确不能派发（配置/前置失败）
 * outcome_unknown → 派发结果不确定，禁止自动重试
 * dead_letter→ 人工介入
 */
export const OUTBOX_STATES = Object.freeze([
  'pending',
  'claimed',
  'dispatching',
  'delivered',
  'acknowledged',
  'retryable',
  'blocked',
  'outcome_unknown',
  'dead_letter',
]);

export const OUTBOX_STATE_SET = new Set(OUTBOX_STATES);

export function runSchemaStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS run_meta (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL
     )`,

    // 事件表：只追加。run_sequence 每个 Run 严格递增。
    `CREATE TABLE IF NOT EXISTS run_event (
       event_id TEXT PRIMARY KEY,
       schema_version INTEGER NOT NULL,
       stream_id TEXT NOT NULL,
       stream_sequence INTEGER NOT NULL,
       run_id TEXT NOT NULL,
       run_sequence INTEGER NOT NULL,
       event_type TEXT NOT NULL,
       adapter_id TEXT,
       external_run_id TEXT,
       correlation_id TEXT,
       occurred_at TEXT NOT NULL,
       recorded_at TEXT NOT NULL,
       payload_json TEXT NOT NULL,
       request_hash TEXT NOT NULL,
       idempotency_key TEXT,
       UNIQUE (stream_id, stream_sequence),
       UNIQUE (run_id, run_sequence)
     )`,

    `CREATE INDEX IF NOT EXISTS idx_run_event_run ON run_event (run_id, run_sequence)`,
    `CREATE INDEX IF NOT EXISTS idx_run_event_type ON run_event (event_type)`,

    // 幂等表：request_hash 用于「同 eventId 不同内容」检测
    `CREATE TABLE IF NOT EXISTS run_idempotency (
       scope TEXT NOT NULL,
       key TEXT NOT NULL,
       request_hash TEXT NOT NULL,
       event_id TEXT NOT NULL,
       created_at TEXT NOT NULL,
       PRIMARY KEY (scope, key)
     )`,

    // Run 投影（可重建）
    `CREATE TABLE IF NOT EXISTS run_projection (
       run_id TEXT PRIMARY KEY,
       principal_id TEXT NOT NULL,
       membership_id TEXT NOT NULL,
       committee_id TEXT NOT NULL,
       mandate_ids_json TEXT NOT NULL,
       organization_revision INTEGER NOT NULL,
       policy_version TEXT NOT NULL,
       adapter_id TEXT NOT NULL,
       adapter_version TEXT NOT NULL,
       runtime_identity_json TEXT,
       external_run_id TEXT,
       external_session_id TEXT,
       request_id TEXT NOT NULL,
       request_fingerprint TEXT NOT NULL,
       request_text TEXT,
       status TEXT NOT NULL,
       waiting_reason TEXT,
       created_at TEXT NOT NULL,
       started_at TEXT,
       completed_at TEXT,
       updated_at TEXT NOT NULL,
       result_artifact_id TEXT,
       result_summary_json TEXT,
       usage_json TEXT,
       error_code TEXT,
       original_max_wall_clock_ms INTEGER,
       original_deadline_at INTEGER,
       last_run_sequence INTEGER NOT NULL DEFAULT 0
     )`,

    `CREATE INDEX IF NOT EXISTS idx_run_projection_principal ON run_projection (principal_id)`,
    `CREATE INDEX IF NOT EXISTS idx_run_projection_status ON run_projection (status)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_run_projection_request ON run_projection (request_id)`,

    // Dispatch Outbox：与 RunRequested 同事务写入
    `CREATE TABLE IF NOT EXISTS run_outbox (
       command_id TEXT PRIMARY KEY,
       run_id TEXT NOT NULL,
       adapter_id TEXT NOT NULL,
       payload_json TEXT NOT NULL,
       state TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0,
       last_error TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       request_fingerprint TEXT,
       lease_until_ms INTEGER,
       claimed_by TEXT,
       claimed_at TEXT,
       container_id TEXT,
       worker_pid TEXT,
       dispatched_at TEXT,
       acknowledged_at TEXT
     )`,

    `CREATE INDEX IF NOT EXISTS idx_run_outbox_state ON run_outbox (state)`,
    `CREATE INDEX IF NOT EXISTS idx_run_outbox_run ON run_outbox (run_id)`,
    `CREATE INDEX IF NOT EXISTS idx_run_outbox_lease ON run_outbox (state, lease_until_ms)`,
    // POC-12.5：一个 Run 只能有唯一一条 Dispatch Outbox
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_run_outbox_run_unique ON run_outbox (run_id)`,

    // Artifact 元数据（内容在文件系统，这里只记引用与哈希）
    `CREATE TABLE IF NOT EXISTS run_artifact (
       artifact_id TEXT PRIMARY KEY,
       run_id TEXT NOT NULL,
       kind TEXT NOT NULL,
       media_type TEXT NOT NULL,
       sha256 TEXT NOT NULL,
       size INTEGER NOT NULL,
       storage_ref TEXT NOT NULL,
       classification TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,

    `CREATE INDEX IF NOT EXISTS idx_run_artifact_run ON run_artifact (run_id)`,

    // POC-12.3：Supervisor 持久化观察状态（不是内存 Map）
    `CREATE TABLE IF NOT EXISTS run_observation (
       run_id TEXT PRIMARY KEY,
       adapter_id TEXT NOT NULL,
       external_run_id TEXT,
       phase TEXT NOT NULL,
       dispatch_state TEXT NOT NULL,
       event_cursor INTEGER NOT NULL DEFAULT 0,
       last_observed_at TEXT,
       last_event_at TEXT,
       worker_json TEXT,
       active_model_requests_json TEXT NOT NULL DEFAULT '[]',
       active_tool_invocations_json TEXT NOT NULL DEFAULT '[]',
       cancellation_state TEXT,
       termination_state TEXT,
       outcome_unknown INTEGER NOT NULL DEFAULT 0,
       updated_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_run_observation_phase ON run_observation (phase)`,
  ];
}

/** 只追加保护：SQL 层禁止 UPDATE/DELETE。 */
export function runAppendOnlyTriggers() {
  return [
    `CREATE TRIGGER IF NOT EXISTS run_event_no_update
       BEFORE UPDATE ON run_event
       BEGIN SELECT RAISE(ABORT, 'run_event is append-only'); END`,
    `CREATE TRIGGER IF NOT EXISTS run_event_no_delete
       BEFORE DELETE ON run_event
       BEGIN SELECT RAISE(ABORT, 'run_event is append-only'); END`,
  ];
}

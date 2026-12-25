// Tool Execution Journal Schema（POC-03）。
//
// 为什么必须与 org_event 分离：
// - 组织事件是「组织事实」，需要长期权威、参与组织不变量。
// - 工具执行是「运行事实」，量大、含调用参数摘要、与组织制度无关。
// 混在一起会让组织事件流被高频运行记录污染，破坏其可读性与重建语义。
//
// 物理上使用独立 SQLite 文件（独立事实域），逻辑上独立的事件类型与投影。

export const JOURNAL_SCHEMA_VERSION = 1;

export const JOURNAL_EVENT_TYPES = Object.freeze([
  'InvocationReceived',
  'InvocationDenied',
  'ApprovalRequested',
  'ApprovalGranted',
  'ApprovalRejected',
  'ExecutionStarted',
  'ExecutionSucceeded',
  'ExecutionFailed',
  'ExecutionOutcomeUnknown',
  'PermitIssued',
  'PermitConsumed',
]);

export const INVOCATION_STATUSES = Object.freeze([
  'received',
  'denied',
  'approval_pending',
  'approved',
  'started',
  'succeeded',
  'failed',
  'outcome_unknown',
  'expired',
  'rejected',
]);

export const JOURNAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tool_journal_event (
  journal_seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id           TEXT    NOT NULL UNIQUE,
  invocation_id      TEXT    NOT NULL,
  event_type         TEXT    NOT NULL,
  schema_version     INTEGER NOT NULL,
  occurred_at        TEXT    NOT NULL,
  payload_json       TEXT    NOT NULL,
  payload_hash       TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tool_journal_invocation
  ON tool_journal_event (invocation_id, journal_seq);

-- 投影：每次工具调用的当前状态
CREATE TABLE IF NOT EXISTS tool_journal_invocation (
  invocation_id      TEXT NOT NULL PRIMARY KEY,
  principal_id       TEXT,
  membership_id      TEXT,
  mandate_ids_json   TEXT NOT NULL DEFAULT '[]',
  action             TEXT,
  tool_id            TEXT,
  tool_version       TEXT,
  risk_level         TEXT,
  request_fingerprint TEXT,
  organization_revision INTEGER,
  policy_version     TEXT,
  approval_id        TEXT,
  approval_status    TEXT,
  permit_id          TEXT,
  permit_consumed    INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL,
  started_at         TEXT,
  finished_at        TEXT,
  result_json        TEXT,
  error_code         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tool_invocation_status ON tool_journal_invocation (status);
CREATE INDEX IF NOT EXISTS idx_tool_invocation_fingerprint ON tool_journal_invocation (request_fingerprint);

CREATE TABLE IF NOT EXISTS tool_journal_state (
  name TEXT NOT NULL PRIMARY KEY,
  last_event_id TEXT,
  rebuilt_at TEXT
);
`;

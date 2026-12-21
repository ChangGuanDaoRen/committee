// POC-01 组织存储 Schema。
//
// 设计原则：
// 1. org_event 是唯一历史事实表：只追加，不 UPDATE、不 DELETE。
// 2. org_stream 记录每个流的当前版本与幂等键索引，作为并发写入的仲裁点。
// 3. org_projection_* 是从事件推导的当前状态视图，可随时删掉重建。
// 4. 三个表在同一个 SQLite 事务内更新，保证「事件 + Projection」一致。
//
// 为什么不用单表存 Projection JSON：本轮只有三类事件，用结构化表能真正验证
// 投影逻辑与一致性，而不是把 JSON 原样存回去自我验证。

export const SCHEMA_VERSION = 1;

export const EVENT_TYPES = Object.freeze([
  'PrincipalRegistered',
  'CommitteeCreated',
  'MembershipGranted',
]);

export const SCHEMA_SQL = `
-- 组织事件：只追加的历史事实。
CREATE TABLE IF NOT EXISTS org_event (
  event_id        TEXT    NOT NULL PRIMARY KEY,
  stream_id       TEXT    NOT NULL,
  stream_revision INTEGER NOT NULL,
  event_type      TEXT    NOT NULL,
  schema_version  INTEGER NOT NULL,
  occurred_at     TEXT    NOT NULL,
  recorded_at     TEXT    NOT NULL,
  actor_ref       TEXT    NOT NULL,
  idempotency_key TEXT,
  payload_json    TEXT    NOT NULL,
  payload_hash    TEXT    NOT NULL,
  UNIQUE (stream_id, stream_revision)
);

CREATE INDEX IF NOT EXISTS idx_org_event_stream ON org_event (stream_id, stream_revision);

-- 幂等键唯一性：同一幂等键只能落一条事件。
-- 内容是否相同由应用层比较 payload_hash；不同则报冲突，不静默覆盖。
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_event_idempotency
  ON org_event (idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 每个流一行：当前版本，用于 expectedRevision 校验。
CREATE TABLE IF NOT EXISTS org_stream (
  stream_id        TEXT    NOT NULL PRIMARY KEY,
  current_revision INTEGER NOT NULL,
  updated_at       TEXT    NOT NULL
);

-- 投影：Principal
CREATE TABLE IF NOT EXISTS org_projection_principal (
  principal_id TEXT NOT NULL PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind         TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

-- 投影：Committee
CREATE TABLE IF NOT EXISTS org_projection_committee (
  committee_id TEXT NOT NULL PRIMARY KEY,
  name         TEXT NOT NULL,
  parent_id    TEXT,
  created_at   TEXT NOT NULL
);

-- 投影：Membership（principal 在某委员会中的成员关系）
CREATE TABLE IF NOT EXISTS org_projection_membership (
  membership_id TEXT NOT NULL PRIMARY KEY,
  principal_id  TEXT NOT NULL,
  committee_id  TEXT NOT NULL,
  role          TEXT NOT NULL,
  granted_at    TEXT NOT NULL,
  revoked_at    TEXT,
  UNIQUE (principal_id, committee_id, role)
);

-- 元数据：记录已应用到的流版本，便于检测投影落后。
CREATE TABLE IF NOT EXISTS org_projection_state (
  projection_name TEXT NOT NULL PRIMARY KEY,
  last_event_id   TEXT,
  last_recorded_at TEXT,
  rebuilt_at      TEXT
);
`;

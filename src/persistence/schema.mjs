// POC-01.1 组织存储 Schema。
//
// 两个版本号必须分清：
// - DB_SCHEMA_VERSION：数据库结构版本（表/列/触发器/索引），存在 PRAGMA user_version。
// - EVENT_SCHEMA_VERSION：单条事件的 payload 结构版本，存在 org_event.schema_version。
// 两者独立演进：加一列是数据库变更，改 payload 字段含义是事件变更。
//
// 设计原则：
// 1. org_event 是唯一历史事实表：只追加。应用层没有 UPDATE/DELETE 路径，
//    数据库层另有触发器阻断（纵深防御，不是防文件级篡改）。
// 2. org_stream 记录流的当前版本，作为并发写入的仲裁点。
// 3. org_projection_* 是从事件推导的当前状态视图，可随时删掉重建。
// 4. 事件与投影在同一 SQLite 事务内更新。

/** 数据库结构版本。v1 = POC-01 原始结构（未写 user_version）；v2 = 加 request_hash 与只追加触发器。 */
export const DB_SCHEMA_VERSION = 2;

/** 事件 payload 结构版本。 */
export const EVENT_SCHEMA_VERSION = 1;

/** POC-01 / POC-02 只使用一个全局事件流。 */
export const STREAM_ID = 'org';

export const EVENT_TYPES = Object.freeze([
  'PrincipalRegistered',
  'CommitteeCreated',
  'MembershipGranted',
]);

/** 新建数据库时的完整结构（v2）。 */
export const CORE_SCHEMA_SQL = `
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
  request_hash    TEXT,
  UNIQUE (stream_id, stream_revision)
);

CREATE INDEX IF NOT EXISTS idx_org_event_stream ON org_event (stream_id, stream_revision);

-- 幂等键唯一性：同一幂等键只能落一条事件。
-- 内容是否相同由应用层比较 request_hash；不同则报冲突，不静默覆盖。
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

/**
 * 只追加保护（数据库层）。
 *
 * 注意边界：这只能挡住「通过 SQL 连接」的 UPDATE/DELETE。
 * 拥有数据库文件写权限的人可以绕过 SQLite 直接改字节，本触发器挡不住，
 * 也不试图挡。文档里必须如实写明这一点。
 */
export const TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS trg_org_event_no_update
BEFORE UPDATE ON org_event
BEGIN
  SELECT RAISE(ABORT, 'ORG_EVENT_APPEND_ONLY: org_event 不允许 UPDATE');
END;

CREATE TRIGGER IF NOT EXISTS trg_org_event_no_delete
BEFORE DELETE ON org_event
BEGIN
  SELECT RAISE(ABORT, 'ORG_EVENT_APPEND_ONLY: org_event 不允许 DELETE');
END;
`;

/**
 * 迁移脚本：每项把结构从 from 推到 to。
 * 只写实际需要的，不做通用迁移框架。
 */
export const MIGRATIONS = Object.freeze([
  {
    from: 1,
    to: 2,
    statements: [
      // v1 没有 request_hash；旧行无法重建当时的完整请求指纹，
      // 因此填 legacy 标记：新请求的指纹永远不会等于它，
      // 遇到同 eventId/幂等键时走「内容不同 → 冲突」，而不是静默去重。
      'ALTER TABLE org_event ADD COLUMN request_hash TEXT',
      "UPDATE org_event SET request_hash = 'legacy:' || payload_hash WHERE request_hash IS NULL",
    ],
  },
]);

// POC-02 组织存储 Schema（数据库结构版本 v3）。
//
// 版本口径：
// - DB_SCHEMA_VERSION：数据库结构版本，存 PRAGMA user_version。
// - EVENT_SCHEMA_VERSION：事件 payload 版本，存 org_event.schema_version。
//   两者独立演进，见 docs/poc/poc-02-domain-core.md。
//
// 约束分工（重要）：
// - 数据库约束只管「数据结构完整性」：主键、外键、唯一、CHECK、必要索引。
// - 复杂组织规则（环检测、级联撤销、Root 唯一性语义）由领域服务负责。
//   不把业务规则全塞进 SQL，否则错误定位与测试都变难。

/** 数据库结构版本。v1=POC-01；v2=POC-01.1；v3=POC-02；v4=POC-03。 */
export const DB_SCHEMA_VERSION = 4;

/** 当前写入事件的 payload 版本。 */
export const EVENT_SCHEMA_VERSION = 3;

/** POC-01 / POC-02 只使用一个全局事件流。 */
export const STREAM_ID = 'org';

export const EVENT_TYPES = Object.freeze([
  'PrincipalRegistered',
  'CommitteeCreated',
  'CommitteeParentChanged',
  'CommitteeArchived',
  'MembershipGranted',
  'MembershipRevoked',
  'RoleDefined',
  'RoleAssigned',
  'RoleAssignmentRevoked',
  'MandateIssued',
  'MandateRevoked',
  'DelegationCreated',
  'DelegationRevoked',
]);

/** 事件表结构（v1 起未变，v2 加 request_hash）。 */
export const EVENT_TABLE_SQL = `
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

CREATE UNIQUE INDEX IF NOT EXISTS ux_org_event_idempotency
  ON org_event (idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS org_stream (
  stream_id        TEXT    NOT NULL PRIMARY KEY,
  current_revision INTEGER NOT NULL,
  updated_at       TEXT    NOT NULL
);
`;

/** v3 投影结构。 */
export const PROJECTION_SQL = `
-- Principal
CREATE TABLE IF NOT EXISTS org_projection_principal (
  principal_id TEXT NOT NULL PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('user-root', 'agent', 'service')),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  created_at   TEXT NOT NULL
);

-- 全组织最多一个 user-root（数据库层兜底；领域层另有明确错误码）
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_principal_single_root
  ON org_projection_principal ((1)) WHERE kind = 'user-root';

-- Committee
CREATE TABLE IF NOT EXISTS org_projection_committee (
  committee_id        TEXT NOT NULL PRIMARY KEY,
  name                TEXT NOT NULL CHECK (length(trim(name)) > 0),
  parent_id           TEXT REFERENCES org_projection_committee(committee_id),
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  charter_revision_ref TEXT,
  created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_committee_parent ON org_projection_committee (parent_id);

-- 最多一个 active 顶级委员会（中央委员会）。
-- 归档后可以再设新的顶级委员会，因此用部分唯一索引而不是全局唯一。
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_committee_single_active_root
  ON org_projection_committee ((1)) WHERE parent_id IS NULL AND status = 'active';

-- Membership（v3 起不再有 role 列）
CREATE TABLE IF NOT EXISTS org_projection_membership (
  membership_id TEXT NOT NULL PRIMARY KEY,
  principal_id  TEXT NOT NULL REFERENCES org_projection_principal(principal_id),
  committee_id  TEXT NOT NULL REFERENCES org_projection_committee(committee_id),
  granted_at    TEXT NOT NULL,
  revoked_at    TEXT,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked'))
);

CREATE INDEX IF NOT EXISTS idx_org_membership_principal ON org_projection_membership (principal_id);
CREATE INDEX IF NOT EXISTS idx_org_membership_committee ON org_projection_membership (committee_id);

-- 同一 (principal, committee) 同时最多一个 active membership。
-- 撤销后可以重新加入（新 id），旧记录保留。
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_membership_active
  ON org_projection_membership (principal_id, committee_id) WHERE status = 'active';

-- RoleDefinition
CREATE TABLE IF NOT EXISTS org_projection_role_definition (
  role_definition_id TEXT NOT NULL PRIMARY KEY,
  committee_id       TEXT NOT NULL REFERENCES org_projection_committee(committee_id),
  name               TEXT NOT NULL CHECK (length(trim(name)) > 0),
  scope              TEXT NOT NULL CHECK (scope IN ('member', 'leadership')),
  defined_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_role_def_committee ON org_projection_role_definition (committee_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_role_def_name
  ON org_projection_role_definition (committee_id, name);

-- RoleAssignment
CREATE TABLE IF NOT EXISTS org_projection_role_assignment (
  role_assignment_id TEXT NOT NULL PRIMARY KEY,
  membership_id      TEXT NOT NULL REFERENCES org_projection_membership(membership_id),
  role_definition_id TEXT NOT NULL REFERENCES org_projection_role_definition(role_definition_id),
  assigned_by        TEXT NOT NULL,
  assigned_at        TEXT NOT NULL,
  revoked_at         TEXT,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked'))
);

CREATE INDEX IF NOT EXISTS idx_org_assignment_membership ON org_projection_role_assignment (membership_id);
CREATE INDEX IF NOT EXISTS idx_org_assignment_role ON org_projection_role_assignment (role_definition_id);

-- 同一 (membership, roleDefinition) 同时最多一个 active assignment。
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_assignment_active
  ON org_projection_role_assignment (membership_id, role_definition_id) WHERE status = 'active';

-- 投影状态
CREATE TABLE IF NOT EXISTS org_projection_state (
  projection_name  TEXT NOT NULL PRIMARY KEY,
  last_event_id    TEXT,
  last_recorded_at TEXT,
  rebuilt_at       TEXT
);
`;

/** v4 授权投影（POC-03）。 */
export const AUTHORIZATION_PROJECTION_SQL = `
-- Mandate
CREATE TABLE IF NOT EXISTS org_projection_mandate (
  mandate_id             TEXT NOT NULL PRIMARY KEY,
  issuer_principal_id    TEXT NOT NULL,
  grantee_principal_id   TEXT NOT NULL,
  committee_id           TEXT NOT NULL REFERENCES org_projection_committee(committee_id),
  membership_id          TEXT NOT NULL REFERENCES org_projection_membership(membership_id),
  basis_role_assignment_id TEXT,
  actions_json           TEXT NOT NULL,
  tool_ids_json          TEXT NOT NULL,
  resource_scope_json    TEXT NOT NULL,
  constraints_json       TEXT NOT NULL,
  valid_from             TEXT NOT NULL,
  expires_at             TEXT NOT NULL,
  delegable              INTEGER NOT NULL CHECK (delegable IN (0, 1)),
  max_delegation_depth   INTEGER NOT NULL CHECK (max_delegation_depth >= 0),
  parent_mandate_id      TEXT,
  delegation_id          TEXT,
  policy_version         TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  issued_at              TEXT NOT NULL,
  revoked_at             TEXT,
  request_fingerprint    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_mandate_grantee ON org_projection_mandate (grantee_principal_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_membership ON org_projection_mandate (membership_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_committee ON org_projection_mandate (committee_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_parent ON org_projection_mandate (parent_mandate_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_delegation ON org_projection_mandate (delegation_id);

-- Delegation
CREATE TABLE IF NOT EXISTS org_projection_delegation (
  delegation_id           TEXT NOT NULL PRIMARY KEY,
  source_mandate_id       TEXT NOT NULL,
  child_mandate_id        TEXT NOT NULL,
  delegator_principal_id  TEXT NOT NULL,
  delegatee_principal_id  TEXT NOT NULL,
  depth                   INTEGER NOT NULL CHECK (depth >= 0),
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at              TEXT NOT NULL,
  revoked_at              TEXT
);

CREATE INDEX IF NOT EXISTS idx_org_delegation_source ON org_projection_delegation (source_mandate_id);
CREATE INDEX IF NOT EXISTS idx_org_delegation_child ON org_projection_delegation (child_mandate_id);
CREATE INDEX IF NOT EXISTS idx_org_delegation_delegatee ON org_projection_delegation (delegatee_principal_id);
`;

/** 只追加保护（数据库层）。 */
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

/** 全新数据库初始化用的完整结构。 */
export const CORE_SCHEMA_SQL = `${EVENT_TABLE_SQL}\n${PROJECTION_SQL}\n${AUTHORIZATION_PROJECTION_SQL}`;

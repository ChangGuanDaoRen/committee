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
export const DB_SCHEMA_VERSION = 6;

/** 当前写入事件的 payload 版本。 */
export const EVENT_SCHEMA_VERSION = 5;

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
  // POC-05 治理事件
  'MeetingScheduled',
  'MeetingOpened',
  'MeetingAttendanceRecorded',
  'MeetingClosed',
  'MeetingCancelled',
  'ProposalSubmitted',
  'ProposalAmended',
  'ProposalWithdrawn',
  'ProposalDeferred',
  'VoteOpened',
  'VoteCast',
  'VoteClosed',
  'DecisionRecorded',
  'MeetingMinutesDrafted',
  'MeetingMinutesApproved',
  // POC-13 组织实体化事件
  'AgendaCreated',
  'AgendaItemAdded',
  'AgendaItemReordered',
  'AgendaFrozen',
  'AgendaAmended',
  'ResolutionIssued',
  'ResolutionSuperseded',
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
  semantic_key       TEXT,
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
  request_fingerprint    TEXT NOT NULL,
  -- POC-05：Decision → Mandate 追溯（历史 Mandate 为 NULL）
  basis_decision_id      TEXT,
  basis_resolution_id    TEXT
);

CREATE INDEX IF NOT EXISTS idx_org_mandate_grantee ON org_projection_mandate (grantee_principal_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_membership ON org_projection_mandate (membership_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_committee ON org_projection_mandate (committee_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_parent ON org_projection_mandate (parent_mandate_id);
CREATE INDEX IF NOT EXISTS idx_org_mandate_delegation ON org_projection_mandate (delegation_id);
-- 一个 Decision 最多对应一个 Mandate；NULL 不参与唯一性（历史 Mandate 不绑定决议）
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_mandate_basis_decision
  ON org_projection_mandate (basis_decision_id) WHERE basis_decision_id IS NOT NULL;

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

/** v5 治理投影（POC-05）。
 *
 * 说明：这些表是**可重建读模型**，事件流仍是唯一权威历史。
 * 不使用 ON DELETE CASCADE 之类会自动抹掉历史的机制。
 */
export const GOVERNANCE_PROJECTION_SQL = `
-- Meeting
CREATE TABLE IF NOT EXISTS org_projection_meeting (
  meeting_id              TEXT NOT NULL PRIMARY KEY,
  committee_id            TEXT NOT NULL,
  title                   TEXT NOT NULL CHECK (length(trim(title)) > 0),
  description             TEXT NOT NULL DEFAULT '',
  scheduled_at            TEXT,
  opened_at               TEXT,
  closed_at               TEXT,
  status                  TEXT NOT NULL CHECK (status IN ('scheduled', 'open', 'closed', 'cancelled')),
  rule_set_id             TEXT NOT NULL,
  rule_set_version        INTEGER NOT NULL CHECK (rule_set_version >= 1),
  rule_set_fingerprint    TEXT NOT NULL,
  electorate_json         TEXT NOT NULL DEFAULT '[]',
  electorate_snapshot_hash TEXT,
  created_by              TEXT NOT NULL,
  created_at              TEXT NOT NULL,
  cancelled_at            TEXT,
  -- POC-13：会议开启时绑定的议程快照（历史会议为 NULL）
  agenda_id               TEXT,
  agenda_content_hash     TEXT
);

CREATE INDEX IF NOT EXISTS idx_org_meeting_committee ON org_projection_meeting (committee_id);
CREATE INDEX IF NOT EXISTS idx_org_meeting_status ON org_projection_meeting (status);

-- Attendance
CREATE TABLE IF NOT EXISTS org_projection_attendance (
  meeting_id    TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  principal_id  TEXT NOT NULL,
  recorded_at   TEXT NOT NULL,
  PRIMARY KEY (meeting_id, membership_id)
);

CREATE INDEX IF NOT EXISTS idx_org_attendance_meeting ON org_projection_attendance (meeting_id);

-- Proposal
CREATE TABLE IF NOT EXISTS org_projection_proposal (
  proposal_id             TEXT NOT NULL PRIMARY KEY,
  meeting_id              TEXT NOT NULL,
  committee_id            TEXT NOT NULL,
  proposer_principal_id   TEXT NOT NULL,
  proposer_membership_id  TEXT NOT NULL,
  title                   TEXT NOT NULL,
  description             TEXT NOT NULL DEFAULT '',
  proposal_type           TEXT NOT NULL,
  mandate_intent_json     TEXT,
  revision                INTEGER NOT NULL CHECK (revision >= 1),
  status                  TEXT NOT NULL CHECK (status IN ('submitted', 'voting', 'decided', 'withdrawn', 'deferred')),
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_proposal_meeting ON org_projection_proposal (meeting_id);
CREATE INDEX IF NOT EXISTS idx_org_proposal_committee ON org_projection_proposal (committee_id);

-- Vote
CREATE TABLE IF NOT EXISTS org_projection_vote (
  vote_id                 TEXT NOT NULL PRIMARY KEY,
  meeting_id              TEXT NOT NULL,
  proposal_id             TEXT NOT NULL,
  committee_id            TEXT NOT NULL,
  rule_set_id             TEXT NOT NULL,
  rule_set_version        INTEGER NOT NULL,
  rule_set_fingerprint    TEXT NOT NULL,
  opened_at               TEXT NOT NULL,
  closed_at               TEXT,
  eligible_json           TEXT NOT NULL DEFAULT '[]',
  attending_json          TEXT NOT NULL DEFAULT '[]',
  quorum_required         INTEGER NOT NULL CHECK (quorum_required >= 0),
  quorum_achieved         INTEGER,
  for_count               INTEGER,
  against_count           INTEGER,
  abstain_count           INTEGER,
  attending_count         INTEGER,
  eligible_count          INTEGER,
  outcome                 TEXT CHECK (outcome IN ('adopted', 'rejected', 'no_quorum')),
  status                  TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  proposal_revision       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_vote_meeting ON org_projection_vote (meeting_id);
CREATE INDEX IF NOT EXISTS idx_org_vote_proposal ON org_projection_vote (proposal_id);

-- Ballot（一人一票由主键保证）
CREATE TABLE IF NOT EXISTS org_projection_ballot (
  vote_id       TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  principal_id  TEXT NOT NULL,
  choice        TEXT NOT NULL CHECK (choice IN ('for', 'against', 'abstain')),
  cast_at       TEXT NOT NULL,
  PRIMARY KEY (vote_id, membership_id)
);

CREATE INDEX IF NOT EXISTS idx_org_ballot_vote ON org_projection_ballot (vote_id);

-- Decision
CREATE TABLE IF NOT EXISTS org_projection_decision (
  decision_id         TEXT NOT NULL PRIMARY KEY,
  meeting_id          TEXT NOT NULL,
  proposal_id         TEXT NOT NULL UNIQUE,
  vote_id             TEXT NOT NULL UNIQUE,
  committee_id        TEXT NOT NULL,
  outcome             TEXT NOT NULL CHECK (outcome IN ('adopted', 'rejected', 'no_quorum')),
  rule_set_id         TEXT NOT NULL,
  rule_set_version    INTEGER NOT NULL,
  rule_set_fingerprint TEXT NOT NULL,
  proposal_revision   INTEGER NOT NULL,
  tally_json          TEXT NOT NULL,
  recorded_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_decision_committee ON org_projection_decision (committee_id);
CREATE INDEX IF NOT EXISTS idx_org_decision_meeting ON org_projection_decision (meeting_id);

-- Minutes
CREATE TABLE IF NOT EXISTS org_projection_minutes (
  minutes_id            TEXT NOT NULL PRIMARY KEY,
  meeting_id            TEXT NOT NULL,
  version               INTEGER NOT NULL CHECK (version >= 1),
  content               TEXT NOT NULL,
  content_hash          TEXT NOT NULL,
  referenced_event_ids_json TEXT NOT NULL DEFAULT '[]',
  decision_ids_json     TEXT NOT NULL DEFAULT '[]',
  -- POC-13：Minutes 与 Agenda / AgendaItem / Proposal / Resolution 的正式关联
  agenda_id             TEXT,
  agenda_item_ids_json  TEXT NOT NULL DEFAULT '[]',
  proposal_ids_json     TEXT NOT NULL DEFAULT '[]',
  resolution_ids_json   TEXT NOT NULL DEFAULT '[]',
  supersedes_minutes_id TEXT,
  status                TEXT NOT NULL CHECK (status IN ('draft', 'approved')),
  created_by            TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  approved_by           TEXT,
  approved_at           TEXT,
  UNIQUE (meeting_id, version)
);

CREATE INDEX IF NOT EXISTS idx_org_minutes_meeting ON org_projection_minutes (meeting_id);
`;

/** POC-13 组织实体化投影（Agenda / AgendaItem / Resolution）。 */
export const ORGANIZATION_MODEL_PROJECTION_SQL = `
CREATE TABLE IF NOT EXISTS org_projection_agenda (
  agenda_id             TEXT NOT NULL PRIMARY KEY,
  meeting_id            TEXT NOT NULL,
  committee_id          TEXT NOT NULL,
  revision              INTEGER NOT NULL CHECK (revision >= 1),
  status                TEXT NOT NULL CHECK (status IN ('draft', 'frozen', 'amended')),
  content_hash          TEXT NOT NULL,
  supersedes_agenda_id  TEXT,
  frozen_at             TEXT,
  created_by            TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_agenda_meeting ON org_projection_agenda (meeting_id);
CREATE INDEX IF NOT EXISTS idx_org_agenda_committee ON org_projection_agenda (committee_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_agenda_revision ON org_projection_agenda (meeting_id, revision);

CREATE TABLE IF NOT EXISTS org_projection_agenda_item (
  agenda_item_id   TEXT NOT NULL PRIMARY KEY,
  agenda_id        TEXT NOT NULL,
  sequence         INTEGER NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT,
  item_type        TEXT NOT NULL CHECK (item_type IN ('report', 'discussion', 'deliberation', 'vote')),
  proposal_id      TEXT,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_at       TEXT NOT NULL,
  UNIQUE (agenda_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_org_agenda_item_agenda ON org_projection_agenda_item (agenda_id, sequence);

CREATE TABLE IF NOT EXISTS org_projection_resolution (
  resolution_id            TEXT NOT NULL PRIMARY KEY,
  decision_id              TEXT NOT NULL,
  committee_id             TEXT NOT NULL,
  meeting_id               TEXT NOT NULL,
  proposal_id              TEXT NOT NULL,
  agenda_item_id           TEXT,
  title                    TEXT NOT NULL,
  body                     TEXT NOT NULL,
  content_hash             TEXT NOT NULL,
  version                  INTEGER NOT NULL CHECK (version >= 1),
  supersedes_resolution_id TEXT,
  status                   TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'superseded')),
  created_by               TEXT,
  created_at               TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_resolution_committee ON org_projection_resolution (committee_id);
CREATE INDEX IF NOT EXISTS idx_org_resolution_meeting ON org_projection_resolution (meeting_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_resolution_decision_version ON org_projection_resolution (decision_id, version);
-- POC-13：同一 Decision 同时只能有一份 issued 的正式 Resolution（更正时旧版先转为 superseded）
CREATE UNIQUE INDEX IF NOT EXISTS ux_org_resolution_issued_decision ON org_projection_resolution (decision_id) WHERE status = 'issued';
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
export const CORE_SCHEMA_SQL = `${EVENT_TABLE_SQL}\n${PROJECTION_SQL}\n${AUTHORIZATION_PROJECTION_SQL}\n${GOVERNANCE_PROJECTION_SQL}\n${ORGANIZATION_MODEL_PROJECTION_SQL}`;

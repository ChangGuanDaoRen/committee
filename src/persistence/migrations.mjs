// 数据库迁移（POC-02）。
//
// 原则：
// 1. 每一步显式声明 from→to，不用 CREATE TABLE IF NOT EXISTS 假装迁移。
// 2. 迁移在事务内执行；SQLite 的 DDL 可回滚（已实测）。
// 3. 迁移只改结构，不改历史事件的 payload。
// 4. 迁移后立刻校验目标版本，不完整就报错而不是继续跑。
//
// v2 → v3 的难点：org_projection_membership 有 role 列且被表级 UNIQUE 引用，
// SQLite 的 DROP COLUMN 在这种情况下会失败（已实测），必须重建表。

import { domainError, ORG_ERROR } from '../domain/errors.mjs';

/** 迁移步骤表。按 from 升序执行。 */
export const MIGRATIONS = Object.freeze([
  {
    from: 1,
    to: 2,
    description: 'POC-01 → POC-01.1：事件表加 request_hash',
    statements: [
      // 旧行无法重建当时的完整请求指纹，标 legacy 前缀：
      // 新请求的指纹永远不会等于它，因此遇到同 eventId/幂等键时
      // 走「内容不同 → 冲突」，不会把旧数据误判为幂等命中。
      'ALTER TABLE org_event ADD COLUMN request_hash TEXT',
      "UPDATE org_event SET request_hash = 'legacy:' || payload_hash WHERE request_hash IS NULL",
    ],
  },
  {
    from: 2,
    to: 3,
    description: 'POC-01.1 → POC-02：投影扩到五类实体，移除 membership.role',
    statements: [
      // 1) 重建 membership 表：移除 role 列，加 status。
      //    role 列被表级 UNIQUE(principal_id, committee_id, role) 引用，
      //    DROP COLUMN 会失败，只能重建。
      //    旧数据里若 status 不存在，按 revoked_at 是否为空推断。
      `CREATE TABLE org_projection_membership_v3 (
         membership_id TEXT NOT NULL PRIMARY KEY,
         principal_id  TEXT NOT NULL,
         committee_id  TEXT NOT NULL,
         granted_at    TEXT NOT NULL,
         revoked_at    TEXT,
         status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked'))
       )`,
      `INSERT INTO org_projection_membership_v3
         (membership_id, principal_id, committee_id, granted_at, revoked_at, status)
       SELECT membership_id, principal_id, committee_id, granted_at, revoked_at,
              CASE WHEN revoked_at IS NULL THEN 'active' ELSE 'revoked' END
       FROM org_projection_membership`,
      'DROP TABLE org_projection_membership',
      'ALTER TABLE org_projection_membership_v3 RENAME TO org_projection_membership',

      // 2) Principal：加 kind 的 CHECK 需要重建表（SQLite 不能加 CHECK）。
      `CREATE TABLE org_projection_principal_v3 (
         principal_id TEXT NOT NULL PRIMARY KEY,
         kind         TEXT NOT NULL CHECK (kind IN ('user-root', 'agent', 'service')),
         display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
         created_at   TEXT NOT NULL
       )`,
      `INSERT INTO org_projection_principal_v3 (principal_id, kind, display_name, created_at)
       SELECT principal_id,
              CASE WHEN kind IN ('user-root', 'agent', 'service') THEN kind ELSE 'agent' END,
              CASE WHEN trim(display_name) = '' THEN principal_id ELSE display_name END,
              created_at
       FROM org_projection_principal`,
      'DROP TABLE org_projection_principal',
      'ALTER TABLE org_projection_principal_v3 RENAME TO org_projection_principal',

      // 3) Committee：加 status 与 charter_revision_ref。
      `CREATE TABLE org_projection_committee_v3 (
         committee_id         TEXT NOT NULL PRIMARY KEY,
         name                 TEXT NOT NULL CHECK (length(trim(name)) > 0),
         parent_id            TEXT REFERENCES org_projection_committee_v3(committee_id),
         status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
         charter_revision_ref TEXT,
         created_at           TEXT NOT NULL
       )`,
      `INSERT INTO org_projection_committee_v3
         (committee_id, name, parent_id, status, charter_revision_ref, created_at)
       SELECT committee_id,
              CASE WHEN trim(name) = '' THEN committee_id ELSE name END,
              parent_id, 'active', NULL, created_at
       FROM org_projection_committee`,
      'DROP TABLE org_projection_committee',
      'ALTER TABLE org_projection_committee_v3 RENAME TO org_projection_committee',
    ],
  },
  {
    from: 3,
    to: 4,
    description: 'POC-02 → POC-03：新增 Mandate / Delegation 授权投影',
    statements: [
      // 授权投影是纯新增：旧数据无需改写。
      // 表结构由 CORE_SCHEMA_SQL 补齐（初始化流程在迁移后会执行它），
      // 这里只做与 v3 数据相关的准备：无。
      // 保留一个显式语句以便未来需要时插入数据迁移。
      'SELECT 1',
    ],
  },
  {
    from: 4,
    to: 5,
    description: 'POC-03 → POC-05：新增治理投影，Mandate 增加 basis_decision_id',
    statements: [
      // 注意：从 v1/v2 直升 v5 的老库里 org_projection_mandate 还不存在
      // （它由 v3→v4 之后的 CORE_SCHEMA_SQL 补齐）。因此这里必须容错：
      // 表不存在时跳过加列，由后续 CORE_SCHEMA_SQL 直接建出带该列的新表。
      // 迁移只负责「已有旧表需要补列」的情形。
      // 迁移语句只做「表已存在则补列」。表不存在的场景由 CORE_SCHEMA_SQL 直接建新表，
      // 这里的 ALTER 由 runMigrations 的 guard 按需执行（见下方 conditional）。
      { conditional: 'add_mandate_basis_decision' },
    ],
  },
  {
    from: 5,
    to: 6,
    description: 'POC-12.9 → POC-13：RoleDefinition 语义键、Mandate basis_resolution_id、Agenda/Resolution 投影',
    statements: [
      { conditional: 'add_role_definition_semantic_key' },
      { conditional: 'add_mandate_basis_resolution' },
      { conditional: 'add_meeting_agenda_binding' },
      { conditional: 'add_minutes_org_links' },
      { conditional: 'add_agenda_created_by' },
      { conditional: 'add_resolution_created_by' },
    ],
  },
]);

/**
 * 把数据库迁移到 targetVersion。
 * @param {object} db database-adapter 句柄
 * @param {number} fromVersion 当前有效版本
 * @param {number} targetVersion 目标版本
 */
export function runMigrations(db, fromVersion, targetVersion) {
  let current = fromVersion;
  for (const step of MIGRATIONS) {
    if (step.from !== current) continue;
    db.transaction(() => {
      for (const statement of step.statements) {
        if (typeof statement === 'object' && statement?.conditional === 'add_mandate_basis_decision') {
          // 只有旧库已经存在 mandate 投影表、且缺该列时才补列。
          const hasTable = db.get(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='org_projection_mandate'",
          );
          if (!hasTable) continue;
          const hasCol = db.all("SELECT name FROM pragma_table_info('org_projection_mandate')")
            .some((c) => c.name === 'basis_decision_id');
          if (!hasCol) db.exec('ALTER TABLE org_projection_mandate ADD COLUMN basis_decision_id TEXT');
          continue;
        }
        if (typeof statement === 'object' && statement?.conditional === 'add_role_definition_semantic_key') {
          const hasTable = db.get(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='org_projection_role_definition'",
          );
          if (!hasTable) continue;
          const hasCol = db.all("SELECT name FROM pragma_table_info('org_projection_role_definition')")
            .some((c) => c.name === 'semantic_key');
          if (!hasCol) db.exec('ALTER TABLE org_projection_role_definition ADD COLUMN semantic_key TEXT');
          continue;
        }
        if (typeof statement === 'object' && statement?.conditional === 'add_mandate_basis_resolution') {
          const hasTable = db.get(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='org_projection_mandate'",
          );
          if (!hasTable) continue;
          const hasCol = db.all("SELECT name FROM pragma_table_info('org_projection_mandate')")
            .some((c) => c.name === 'basis_resolution_id');
          if (!hasCol) db.exec('ALTER TABLE org_projection_mandate ADD COLUMN basis_resolution_id TEXT');
          continue;
        }
        if (typeof statement === 'object' && statement?.conditional === 'add_meeting_agenda_binding') {
          const hasTable = db.get(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='org_projection_meeting'",
          );
          if (!hasTable) continue;
          const cols = new Set(db.all("SELECT name FROM pragma_table_info('org_projection_meeting')").map((c) => c.name));
          if (!cols.has('agenda_id')) db.exec('ALTER TABLE org_projection_meeting ADD COLUMN agenda_id TEXT');
          if (!cols.has('agenda_content_hash')) db.exec('ALTER TABLE org_projection_meeting ADD COLUMN agenda_content_hash TEXT');
          continue;
        }
        if (typeof statement === 'object' && statement?.conditional === 'add_minutes_org_links') {
          const hasTable = db.get(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='org_projection_minutes'",
          );
          if (!hasTable) continue;
          const cols = new Set(db.all("SELECT name FROM pragma_table_info('org_projection_minutes')").map((c) => c.name));
          if (!cols.has('agenda_id')) db.exec('ALTER TABLE org_projection_minutes ADD COLUMN agenda_id TEXT');
          if (!cols.has('agenda_item_ids_json')) db.exec("ALTER TABLE org_projection_minutes ADD COLUMN agenda_item_ids_json TEXT NOT NULL DEFAULT '[]'");
          if (!cols.has('proposal_ids_json')) db.exec("ALTER TABLE org_projection_minutes ADD COLUMN proposal_ids_json TEXT NOT NULL DEFAULT '[]'");
          if (!cols.has('resolution_ids_json')) db.exec("ALTER TABLE org_projection_minutes ADD COLUMN resolution_ids_json TEXT NOT NULL DEFAULT '[]'");
          continue;
        }
        if (typeof statement === 'object' && statement?.conditional === 'add_agenda_created_by') {
          const hasTable = db.get(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='org_projection_agenda'",
          );
          if (!hasTable) continue;
          const cols = new Set(db.all("SELECT name FROM pragma_table_info('org_projection_agenda')").map((c) => c.name));
          if (!cols.has('created_by')) db.exec('ALTER TABLE org_projection_agenda ADD COLUMN created_by TEXT');
          continue;
        }
        if (typeof statement === 'object' && statement?.conditional === 'add_resolution_created_by') {
          const hasTable = db.get(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='org_projection_resolution'",
          );
          if (!hasTable) continue;
          const cols = new Set(db.all("SELECT name FROM pragma_table_info('org_projection_resolution')").map((c) => c.name));
          if (!cols.has('created_by')) db.exec('ALTER TABLE org_projection_resolution ADD COLUMN created_by TEXT');
          continue;
        }
        db.exec(statement);
      }
      db.setUserVersion(step.to);
    });
    current = step.to;
  }
  if (current !== targetVersion) {
    throw domainError(
      ORG_ERROR.INVALID_INPUT,
      `迁移停在版本 ${current}，目标 ${targetVersion}（缺少迁移步骤）`,
      { current, target: targetVersion },
    );
  }
  return current;
}

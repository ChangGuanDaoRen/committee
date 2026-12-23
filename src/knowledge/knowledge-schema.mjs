// Knowledge schema（POC-06）。
//
// 独立的 knowledge.db，与 org.db / tool-journal.db / runtime.db 分离。
//
// 为什么独立：知识内容体量与生命周期不同于组织事实，搜索频繁，
// 且不应拖慢 Org Store 重建。
//
// 但要注意：**Org Store 仍是组织事实的唯一权威。**
// Knowledge Store 是独立的知识内容域，不能决定正式组织状态。

/** 知识库结构版本。 */
export const KNOWLEDGE_DB_SCHEMA_VERSION = 2;

/** 知识事件结构版本。 */
export const KNOWLEDGE_EVENT_SCHEMA_VERSION = 1;

/** 单一知识流。 */
export const KNOWLEDGE_STREAM_ID = 'knowledge';

/**
 * 六类 Knowledge Space（基于 TDR-009）。
 *
 * 每一类的归属与访问规则不同，不能混为一谈。
 */
export const KNOWLEDGE_KINDS = Object.freeze([
  'personal_private',      // 个人私有知识：只有 owner 可读写
  'member_memory',         // 成员个人记忆：绑定 owner
  'role_memory',           // 职务记忆：绑定 committee + roleDefinition
  'committee_knowledge',   // 委员会公共知识：绑定 committee
  'official_archive',      // 正式组织档案：只存 SourceRef，不复制权威文本
  'execution_trace',       // 执行追踪引用：只存引用与摘要
]);

export const KNOWLEDGE_KIND_SET = new Set(KNOWLEDGE_KINDS);

/** 分类等级（复用数据域概念）。 */
export const KNOWLEDGE_CLASSIFICATIONS = Object.freeze(['public', 'internal', 'confidential']);
export const KNOWLEDGE_CLASSIFICATION_SET = new Set(KNOWLEDGE_CLASSIFICATIONS);

/** 默认分类：新项目一律 confidential，不因委员会名含「公共」就降级。 */
export const DEFAULT_CLASSIFICATION = 'confidential';

/** 项目状态。 */
export const KNOWLEDGE_ITEM_STATUSES = Object.freeze(['active', 'archived']);

/** 允许的文本内容类型。 */
export const TEXT_CONTENT_TYPES = Object.freeze([
  'text/plain', 'text/markdown', 'application/json',
]);

/** 允许的附件内容类型（不解析预览）。 */
export const ATTACHMENT_CONTENT_TYPES = Object.freeze([
  'application/pdf', 'image/png', 'image/jpeg', 'image/webp',
]);

export const ALLOWED_CONTENT_TYPES = Object.freeze([
  ...TEXT_CONTENT_TYPES, ...ATTACHMENT_CONTENT_TYPES,
]);

/** 明确拒绝的类型（HTML/SVG/脚本/可执行）。 */
export const FORBIDDEN_CONTENT_TYPES = Object.freeze([
  'text/html', 'application/xhtml+xml', 'image/svg+xml',
  'text/javascript', 'application/javascript', 'application/x-msdownload',
  'application/x-sh', 'application/x-elf',
]);

/** 大小上限。 */
export const MAX_TEXT_BYTES = 1024 * 1024;          // 1 MB
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

/** 官方档案允许引用的源类型。 */
export const SOURCE_TYPES = Object.freeze([
  'org:meeting', 'org:proposal', 'org:vote', 'org:decision', 'org:minutes',
  'runtime:run', 'runtime:tool-invocation', 'runtime:artifact',
]);

export const SOURCE_TYPE_SET = new Set(SOURCE_TYPES);

/** 知识事件类型。 */
export const KNOWLEDGE_EVENT_TYPES = Object.freeze([
  'KnowledgeItemCreated',
  'KnowledgeVersionAdded',
  'KnowledgeItemArchived',
  'KnowledgeReferenceAdded',
  'KnowledgeOfficialReferenceLinked',
]);

export const KNOWLEDGE_EVENT_TYPE_SET = new Set(KNOWLEDGE_EVENT_TYPES);

/** 建表语句。 */
export function knowledgeSchemaStatements() {
  return [
    `CREATE TABLE IF NOT EXISTS knowledge_meta (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL
     )`,

    // 事件表：只追加
    `CREATE TABLE IF NOT EXISTS knowledge_event (
       event_id TEXT PRIMARY KEY,
       schema_version INTEGER NOT NULL,
       stream_id TEXT NOT NULL,
       stream_revision INTEGER NOT NULL,
       event_type TEXT NOT NULL,
       occurred_at TEXT NOT NULL,
       recorded_at TEXT NOT NULL,
       payload_json TEXT NOT NULL,
       request_hash TEXT NOT NULL,
       idempotency_key TEXT,
       actor_ref TEXT NOT NULL,
       UNIQUE (stream_id, stream_revision)
     )`,

    `CREATE INDEX IF NOT EXISTS idx_knowledge_event_type ON knowledge_event (event_type)`,

    `CREATE TABLE IF NOT EXISTS knowledge_stream (
       stream_id TEXT PRIMARY KEY,
       current_revision INTEGER NOT NULL DEFAULT 0
     )`,

    `CREATE TABLE IF NOT EXISTS knowledge_idempotency (
       key TEXT PRIMARY KEY,
       request_hash TEXT NOT NULL,
       event_id TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,

    // Item 投影
    `CREATE TABLE IF NOT EXISTS knowledge_projection_item (
       item_id TEXT NOT NULL PRIMARY KEY,
       kind TEXT NOT NULL,
       title TEXT NOT NULL,
       summary TEXT NOT NULL DEFAULT '',
       content_type TEXT NOT NULL,
       classification TEXT NOT NULL,
       owner_principal_id TEXT,
       committee_id TEXT,
       role_definition_id TEXT,
       source_ref TEXT,
       source_hash TEXT,
       current_version INTEGER NOT NULL DEFAULT 1,
       status TEXT NOT NULL,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       created_by TEXT NOT NULL
     )`,

    `CREATE INDEX IF NOT EXISTS idx_knowledge_item_kind ON knowledge_projection_item (kind)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_item_owner ON knowledge_projection_item (owner_principal_id)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_item_committee ON knowledge_projection_item (committee_id)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_item_status ON knowledge_projection_item (status)`,

    // Version 投影
    `CREATE TABLE IF NOT EXISTS knowledge_projection_version (
       version_id TEXT NOT NULL PRIMARY KEY,
       item_id TEXT NOT NULL,
       version INTEGER NOT NULL,
       content_hash TEXT NOT NULL,
       content_size INTEGER NOT NULL,
       content_type TEXT NOT NULL,
       created_by TEXT NOT NULL,
       created_at TEXT NOT NULL,
       change_summary TEXT NOT NULL DEFAULT '',
       UNIQUE (item_id, version)
     )`,

    `CREATE INDEX IF NOT EXISTS idx_knowledge_version_item ON knowledge_projection_version (item_id)`,

    // Reference 投影（知识项之间的引用 + 官方档案引用）
    `CREATE TABLE IF NOT EXISTS knowledge_projection_reference (
       reference_id TEXT NOT NULL PRIMARY KEY,
       item_id TEXT NOT NULL,
       source_type TEXT NOT NULL,
       source_id TEXT NOT NULL,
       source_hash TEXT,
       committee_id TEXT,
       created_by TEXT NOT NULL,
       created_at TEXT NOT NULL,
       UNIQUE (item_id, source_type, source_id)
     )`,

    `CREATE INDEX IF NOT EXISTS idx_knowledge_ref_item ON knowledge_projection_reference (item_id)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_ref_source ON knowledge_projection_reference (source_type, source_id)`,

    // ---- POC-10：外部知识源修改提案（Obsidian CLI）----
    //
    // 不复用 knowledge_projection_*：提案不是知识项版本，
    // 它是「对 Vault 里某个真实文件的修改请求」，生命周期是
    // 待审 → 已批 → 已应用，并且必须绑定 baseContentHash 做 CAS。
    `CREATE TABLE IF NOT EXISTS knowledge_change_proposal (
       proposal_id TEXT NOT NULL PRIMARY KEY,
       source_id TEXT NOT NULL,
       relative_path TEXT NOT NULL,
       base_content_hash TEXT NOT NULL,
       proposed_content_hash TEXT NOT NULL,
       proposed_content TEXT NOT NULL,
       content_size INTEGER NOT NULL,
       reason TEXT NOT NULL DEFAULT '',
       actor_ref TEXT NOT NULL,
       run_id TEXT,
       status TEXT NOT NULL,
       created_at TEXT NOT NULL,
       approved_at TEXT,
       approved_by TEXT,
       applied_at TEXT,
       applied_hash TEXT,
       last_error TEXT
     )`,

    `CREATE INDEX IF NOT EXISTS idx_knowledge_proposal_source ON knowledge_change_proposal (source_id, relative_path)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_proposal_status ON knowledge_change_proposal (status)`,
  ];
}

/** 只追加保护。 */
export function knowledgeAppendOnlyTriggers() {
  return [
    `CREATE TRIGGER IF NOT EXISTS knowledge_event_no_update
       BEFORE UPDATE ON knowledge_event
       BEGIN SELECT RAISE(ABORT, 'knowledge_event is append-only'); END`,
    `CREATE TRIGGER IF NOT EXISTS knowledge_event_no_delete
       BEFORE DELETE ON knowledge_event
       BEGIN SELECT RAISE(ABORT, 'knowledge_event is append-only'); END`,
  ];
}

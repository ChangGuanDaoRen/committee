// Knowledge Service（POC-06）。
//
// 职责：知识项的创建、版本、归档、引用、搜索。
//
// 硬约束：
// 1. Blob 先落盘再写事件；事件里的 contentHash 必须与 Blob 一致。
// 2. 每次写用 readSnapshot 的 revision 做并发仲裁。
// 3. 官方档案引用必须校验源对象真实存在且属于同一委员会。
// 4. 版本只追加，不覆盖历史。
// 5. 不接受调用方传入 contentHash（由服务端计算）。

import crypto from 'node:crypto';
import { knowledgeError, KNOWLEDGE_ERROR } from './knowledge-errors.mjs';
import {
  KNOWLEDGE_KIND_SET, KNOWLEDGE_CLASSIFICATION_SET, SOURCE_TYPE_SET,
  DEFAULT_CLASSIFICATION,
} from './knowledge-schema.mjs';
import { assertAllowedContentType } from './content-store.mjs';
import { checkCreateScope, checkScopeAccess, REFERENCE_KINDS } from './knowledge-access-policy.mjs';

/**
 * 把 store 返回的 camelCase item 归一化成 checkScopeAccess 期望的 snake_case。
 * 两个 applier（Db / Memory）与公开 API 的字段风格不同，这里统一。
 */
function toScopeItem(item) {
  return {
    kind: item.kind,
    owner_principal_id: item.owner_principal_id ?? item.ownerPrincipalId ?? null,
    committee_id: item.committee_id ?? item.committeeId ?? null,
    role_definition_id: item.role_definition_id ?? item.roleDefinitionId ?? null,
  };
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

const MAX_TITLE = 500;
const MAX_SUMMARY = 5000;
const MAX_CHANGE_SUMMARY = 1000;

function requireString(value, field, maxLength) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, `${field} 必须是非空字符串`, { field });
  }
  if (maxLength && value.length > maxLength) {
    throw knowledgeError(
      KNOWLEDGE_ERROR.INVALID_INPUT,
      `${field} 超过长度上限 ${maxLength}`,
      { field, length: value.length },
    );
  }
  return value;
}

/**
 * 创建 Knowledge Service。
 *
 * @param {object} deps
 * @param {object} deps.store Knowledge Store
 * @param {object} deps.contentStore Content Store
 * @param {object} deps.orgStore Org Store（读取组织快照，校验归属与源对象）
 * @param {function} deps.now
 */
export function createKnowledgeService({ store, contentStore, orgStore, now = () => Date.now() }) {
  /**
   * 校验官方档案 / 执行追踪引用的源对象是否存在且属于同一委员会。
   *
   * 这是「不复制权威文本」的技术保障：只存引用，读取时重新校验。
   */
  function resolveSourceReference({ sourceType, sourceId, committeeId, expectedHash = null }) {
    if (!SOURCE_TYPE_SET.has(sourceType)) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_TYPE_UNKNOWN,
        `未知来源类型：${sourceType}`,
        { sourceType, allowed: [...SOURCE_TYPE_SET] },
      );
    }
    const org = orgStore.readSnapshot();
    const [prefix, entity] = sourceType.split(':');

    if (prefix === 'org') {
      const table = {
        meeting: org.meetings,
        proposal: org.proposals,
        vote: org.votes,
        decision: org.decisions,
        minutes: org.minutes,
      }[entity];
      if (!table) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.SOURCE_TYPE_UNKNOWN,
          `未知组织实体：${entity}`,
          { sourceType },
        );
      }
      const keyField = {
        meeting: 'meeting_id',
        proposal: 'proposal_id',
        vote: 'vote_id',
        decision: 'decision_id',
        minutes: 'minutes_id',
      }[entity];
      const row = table.find((r) => r[keyField] === sourceId);
      if (!row) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.SOURCE_NOT_FOUND,
          `源对象不存在：${sourceType}:${sourceId}`,
          { sourceType, sourceId },
        );
      }
      if (row.committee_id !== committeeId) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.SCOPE_MISMATCH,
          `源对象属于委员会 ${row.committee_id}，不是 ${committeeId}`,
          { sourceType, sourceId, committeeId },
        );
      }
      // 计算源 Hash（用于发现源对象被改动）
      const hash = crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex');
      if (expectedHash && expectedHash !== hash) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.SOURCE_HASH_MISMATCH,
          `源对象 Hash 不匹配：${sourceType}:${sourceId}`,
          { sourceType, sourceId },
        );
      }
      return { row, hash, committeeId: row.committee_id };
    }

    if (prefix === 'runtime') {
      // runtime:run / runtime:tool-invocation / runtime:artifact
      // 这些需要 Runtime Store 与 Tool Journal，本阶段由调用方注入查询函数。
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_NOT_FOUND,
        `runtime 引用需要由 Runtime 层校验：${sourceType}:${sourceId}`,
        { sourceType, sourceId, needsRuntimeCheck: true },
      );
    }

    throw knowledgeError(KNOWLEDGE_ERROR.SOURCE_TYPE_UNKNOWN, `未知来源前缀：${prefix}`);
  }

  /**
   * 创建知识项。
   */
  function createItem({
    actorContext, kind, title, summary = '', contentType, content,
    classification = DEFAULT_CLASSIFICATION,
    ownerPrincipalId = null, committeeId = null, roleDefinitionId = null,
    sourceRef = null, changeSummary = 'initial',
  }) {
    const principalId = actorContext.principalId;

    if (!KNOWLEDGE_KIND_SET.has(kind)) {
      throw knowledgeError(KNOWLEDGE_ERROR.INVALID_KIND, `未知知识类型：${String(kind)}`, { kind });
    }
    if (!KNOWLEDGE_CLASSIFICATION_SET.has(classification)) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.INVALID_CLASSIFICATION,
        `未知分类：${String(classification)}`,
        { classification, allowed: [...KNOWLEDGE_CLASSIFICATION_SET] },
      );
    }
    requireString(title, 'title', MAX_TITLE);
    if (typeof summary !== 'string' || summary.length > MAX_SUMMARY) {
      throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, `summary 必须是不超过 ${MAX_SUMMARY} 的字符串`);
    }
    const baseContentType = assertAllowedContentType(contentType);

    // 归属校验
    const org = orgStore.readSnapshot();
    const fields = { ownerPrincipalId, committeeId, roleDefinitionId, sourceRef };
    const scopeCheck = checkCreateScope({
      kind, fields, principalId, snapshot: org,
    });
    if (!scopeCheck.allowed) {
      throw knowledgeError(
        scopeCheck.reasonCode,
        `无权创建该知识项：${scopeCheck.reason}`,
        { kind },
      );
    }

    // 引用类必须校验源对象
    let sourceHash = null;
    if (REFERENCE_KINDS.includes(kind)) {
      if (!sourceRef) {
        throw knowledgeError(
          KNOWLEDGE_ERROR.SOURCE_NOT_FOUND,
          `${kind} 必须提供 sourceRef`,
          { kind },
        );
      }
      const resolved = resolveSourceReference({
        sourceType: sourceRef.split(':').slice(0, 2).join(':'),
        sourceId: sourceRef.split(':').slice(2).join(':'),
        committeeId,
      });
      sourceHash = resolved.hash;
    }

    // Blob 先落盘
    const { hash, size } = contentStore.write(content, baseContentType);

    const itemId = newId('ki');
    const versionId = newId('kv');
    const revision = store.currentRevision();

    const events = [{
      eventType: 'KnowledgeItemCreated',
      actorRef: `principal:${principalId}`,
      expectedRevision: revision,
      idempotencyKey: `knowledge-item:${itemId}`,
      payload: {
        itemId,
        kind,
        title,
        summary,
        contentType: baseContentType,
        classification,
        ownerPrincipalId,
        committeeId,
        roleDefinitionId,
        sourceRef,
        sourceHash,
        versionId,
        contentHash: hash,
        contentSize: size,
        createdBy: `principal:${principalId}`,
        changeSummary,
      },
    }];

    // 引用类：创建时即写入一条官方/追踪引用（与 Item 同批原子提交）
    if (REFERENCE_KINDS.includes(kind)) {
      events.push({
        eventType: kind === 'official_archive'
          ? 'KnowledgeOfficialReferenceLinked' : 'KnowledgeReferenceAdded',
        actorRef: `principal:${principalId}`,
        idempotencyKey: `knowledge-ref:${itemId}:${sourceRef.split(':').slice(0, 2).join(':')}:${sourceRef.split(':').slice(2).join(':')}`,
        payload: {
          referenceId: newId('kref'),
          itemId,
          sourceType: sourceRef.split(':').slice(0, 2).join(':'),
          sourceId: sourceRef.split(':').slice(2).join(':'),
          sourceHash,
          committeeId,
          createdBy: `principal:${principalId}`,
        },
      });
    }

    const result = store.appendEvents(events, { expectedRevision: revision });

    return { itemId, versionId, version: 1, contentHash: hash, contentSize: size, event: result.applied[0] };
  }

  /**
   * 追加新版本。
   */
  function addVersion({
    actorContext, itemId, content, contentType = null, changeSummary = '',
  }) {
    const principalId = actorContext.principalId;
    const item = store.getItem(itemId);
    if (!item) {
      throw knowledgeError(KNOWLEDGE_ERROR.ITEM_NOT_FOUND, `知识项不存在：${itemId}`, { itemId });
    }
    if (item.status === 'archived') {
      throw knowledgeError(KNOWLEDGE_ERROR.ITEM_ARCHIVED, `已归档的知识项不能追加版本：${itemId}`, { itemId });
    }
    requireString(changeSummary || 'update', 'changeSummary', MAX_CHANGE_SUMMARY);

    // 归属校验（只有能访问的人才能改）
    const org = orgStore.readSnapshot();
    const scopeCheck = checkScopeAccess({ item: toScopeItem(item), principalId, snapshot: org });
    if (!scopeCheck.allowed) {
      throw knowledgeError(
        scopeCheck.reasonCode,
        `无权修改该知识项：${scopeCheck.reason}`,
        { itemId },
      );
    }

    const effectiveContentType = assertAllowedContentType(contentType ?? item.contentType ?? item.content_type);
    const { hash, size } = contentStore.write(content, effectiveContentType);

    const versionId = newId('kv');
    const nextVersion = (item.currentVersion ?? item.current_version) + 1;
    const revision = store.currentRevision();

    const result = store.appendEvents([{
      eventType: 'KnowledgeVersionAdded',
      actorRef: `principal:${principalId}`,
      expectedRevision: revision,
      idempotencyKey: `knowledge-version:${itemId}:${nextVersion}`,
      payload: {
        itemId,
        versionId,
        version: nextVersion,
        contentHash: hash,
        contentSize: size,
        contentType: effectiveContentType,
        createdBy: `principal:${principalId}`,
        changeSummary: changeSummary || 'update',
      },
    }], { expectedRevision: revision });

    return { itemId, versionId, version: nextVersion, contentHash: hash, contentSize: size, event: result.applied[0] };
  }

  /**
   * 归档知识项。归档后不能追加版本，历史版本仍可读。
   */
  function archiveItem({ actorContext, itemId }) {
    const principalId = actorContext.principalId;
    const item = store.getItem(itemId);
    if (!item) {
      throw knowledgeError(KNOWLEDGE_ERROR.ITEM_NOT_FOUND, `知识项不存在：${itemId}`, { itemId });
    }
    if (item.status === 'archived') {
      throw knowledgeError(KNOWLEDGE_ERROR.ITEM_ARCHIVED, `知识项已归档：${itemId}`, { itemId });
    }
    const org = orgStore.readSnapshot();
    const scopeCheck = checkScopeAccess({ item: toScopeItem(item), principalId, snapshot: org });
    if (!scopeCheck.allowed) {
      throw knowledgeError(scopeCheck.reasonCode, `无权归档：${scopeCheck.reason}`, { itemId });
    }

    const revision = store.currentRevision();
    const result = store.appendEvents([{
      eventType: 'KnowledgeItemArchived',
      actorRef: `principal:${principalId}`,
      expectedRevision: revision,
      idempotencyKey: `knowledge-archive:${itemId}`,
      payload: { itemId },
    }], { expectedRevision: revision });
    return { itemId, event: result.applied[0] };
  }

  /**
   * 添加引用（知识项 → 组织对象 / Run / Tool Invocation）。
   */
  function addReference({ actorContext, itemId, sourceType, sourceId }) {
    const principalId = actorContext.principalId;
    const item = store.getItem(itemId);
    if (!item) {
      throw knowledgeError(KNOWLEDGE_ERROR.ITEM_NOT_FOUND, `知识项不存在：${itemId}`, { itemId });
    }
    const org = orgStore.readSnapshot();
    const scopeCheck = checkScopeAccess({ item: toScopeItem(item), principalId, snapshot: org });
    if (!scopeCheck.allowed) {
      throw knowledgeError(scopeCheck.reasonCode, `无权为该知识项添加引用：${scopeCheck.reason}`, { itemId });
    }

    const resolved = resolveSourceReference({
      sourceType, sourceId, committeeId: item.committee_id,
    });

    const referenceId = newId('kref');
    const revision = store.currentRevision();
    const eventType = item.kind === 'official_archive'
      ? 'KnowledgeOfficialReferenceLinked'
      : 'KnowledgeReferenceAdded';

    const result = store.appendEvents([{
      eventType,
      actorRef: `principal:${principalId}`,
      expectedRevision: revision,
      idempotencyKey: `knowledge-ref:${itemId}:${sourceType}:${sourceId}`,
      payload: {
        referenceId,
        itemId,
        sourceType,
        sourceId,
        sourceHash: resolved.hash,
        committeeId: item.committee_id,
        createdBy: `principal:${principalId}`,
      },
    }], { expectedRevision: revision });

    return { referenceId, event: result.applied[0] };
  }

  /** 读取内容（校验 Hash）。 */
  function readContent({ itemId, version = null }) {
    const item = store.getItem(itemId);
    if (!item) {
      throw knowledgeError(KNOWLEDGE_ERROR.ITEM_NOT_FOUND, `知识项不存在：${itemId}`, { itemId });
    }
    // store 返回 camelCase（currentVersion）；内部历史代码用 snake_case，
    // 这里两者都接受，避免字段名不一致导致读到 undefined。
    const effectiveVersion = version ?? item.currentVersion ?? item.current_version;
    const v = store.getVersion(itemId, effectiveVersion);
    if (!v) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.VERSION_NOT_FOUND,
        `版本不存在：${itemId} v${effectiveVersion}`,
        { itemId, version: effectiveVersion },
      );
    }
    const buf = contentStore.read(v.contentHash ?? v.content_hash);
    return { version: v, content: buf.toString('utf8') };
  }

  return Object.freeze({
    createItem,
    addVersion,
    archiveItem,
    addReference,
    readContent,
    resolveSourceReference,
  });
}

// Portable Knowledge Profile（POC-11）。
//
// 跨设备迁移的是**知识来源配置**（Source Registry + Project Registry 的结构化描述），
// 不是 Vault 正文，也不是任何凭据。
//
// 硬约束：
// 1. 导出只走白名单字段；绝不包含：绝对路径、用户目录、Passkey、API Key、
//    Token、DPAPI KEK、Session、Instance ID、数据库路径。
// 2. 导入默认只能 dry-run；必须逐项显式确认才能落成新配置。
// 3. 新设备必须重新发现 Vault：Profile 只带 Vault 名称，不带路径；
//    Vault 必须在本机存在且唯一，否则该来源被拒（不猜、不复用旧路径）。
// 4. 导入默认降级：可写来源一律先降为 read_only，写权限必须单独确认。
// 5. 未知字段不静默丢弃：直接报错（防止配置被悄悄改写）。

import crypto from 'node:crypto';

export const PROFILE_SCHEMA_VERSION = 1;
export const PROFILE_KIND = 'committee-knowledge-profile';

/** POC-11.1：恶意输入防护上限。 */
export const PROFILE_LIMITS = Object.freeze({
  maxBytes: 256 * 1024,
  maxDepth: 8,
  maxSources: 200,
  maxProjects: 200,
  maxRelatedSources: 50,
  maxDocumentPatterns: 50,
  maxStringLength: 512,
  maxCapabilities: 16,
});

/** 原型污染 / 危险键 */
const DANGEROUS_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

function measureDepth(value, depth = 0) {
  if (depth > 64) return depth; // 早停，防止爆栈
  if (value === null || typeof value !== 'object') return depth;
  let max = depth;
  const values = Array.isArray(value) ? value : Object.values(value);
  for (const v of values) max = Math.max(max, measureDepth(v, depth + 1));
  return max;
}

/** 导出允许的字段（白名单）。 */
const SOURCE_FIELDS = Object.freeze([
  'sourceId', 'sourceType', 'displayName', 'vaultName', 'accessMode', 'capabilities',
]);
const PROJECT_FIELDS = Object.freeze([
  'projectId', 'displayName', 'description', 'primarySourceId', 'relatedSourceIds',
  'documentPatterns',
]);

/** 明确禁止出现在 Profile 里的字段名（防御性：即使有人塞进来也拒绝）。 */
export const FORBIDDEN_PROFILE_KEYS = Object.freeze([
  'hostPath', 'path', 'absolutePath', 'vaultPath', 'userPath', 'homeDir',
  'privateKey', 'publicKey', 'credentialId', 'apiKey', 'token', 'accessToken',
  'refreshToken', 'sessionId', 'session', 'kek', 'dpapi', 'instanceId',
  'dataDir', 'dbPath', 'databasePath', 'password', 'secret',
  // 导入 Profile 绝不产生组织授权
  'mandates', 'mandate', 'delegations', 'delegation', 'authorization',
  'grants', 'roles', 'memberships', 'permissions',
]);

export const PROFILE_ERROR = Object.freeze({
  INVALID: 'PROFILE_INVALID',
  UNKNOWN_FIELD: 'PROFILE_UNKNOWN_FIELD',
  FORBIDDEN_FIELD: 'PROFILE_FORBIDDEN_FIELD',
  UNSUPPORTED_SCHEMA: 'PROFILE_UNSUPPORTED_SCHEMA',
  HASH_MISMATCH: 'PROFILE_HASH_MISMATCH',
  CONFIRMATION_REQUIRED: 'PROFILE_CONFIRMATION_REQUIRED',
  VAULT_UNKNOWN: 'PROFILE_VAULT_UNKNOWN',
  VAULT_AMBIGUOUS: 'PROFILE_VAULT_AMBIGUOUS',
});

export class ProfileError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ProfileError';
    this.code = code;
    this.details = details;
  }
}

function profileError(code, message, details = null) {
  return new ProfileError(code, message, details);
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

function hashOf(value) {
  return crypto.createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

/** 递归检查是否含禁用字段。 */
function assertNoForbiddenKeys(value, pathPrefix = '') {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoForbiddenKeys(v, `${pathPrefix}[${i}]`));
    return;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.includes(key)) {
      throw profileError(
        PROFILE_ERROR.FORBIDDEN_FIELD,
        `Profile 含危险字段名（原型污染）：${pathPrefix}${key}`,
        { field: key, path: `${pathPrefix}${key}` },
      );
    }
    if (FORBIDDEN_PROFILE_KEYS.includes(key)) {
      throw profileError(
        PROFILE_ERROR.FORBIDDEN_FIELD,
        `Profile 不得包含受限字段：${pathPrefix}${key}`,
        { field: key, path: `${pathPrefix}${key}` },
      );
    }
    assertNoForbiddenKeys(value[key], `${pathPrefix}${key}.`);
  }
}

const ALLOWED_CAPS = Object.freeze(['read', 'search', 'backlinks', 'create', 'append', 'update']);

/**
 * 导出 Profile（只含结构，不含任何凭据与路径）。
 */
export function exportProfile({ sources = [], projects = [], now = () => new Date() } = {}) {
  const outSources = sources.map((s) => {
    const entry = {
      sourceId: s.sourceId,
      sourceType: s.sourceType,
      displayName: s.displayName,
      vaultName: s.vaultName ?? null,
      accessMode: s.accessMode,
      capabilities: Object.fromEntries(
        ALLOWED_CAPS.map((k) => [k, s.capabilities?.[k] === true]),
      ),
    };
    return entry;
  });

  const outProjects = projects.map((p) => ({
    projectId: p.projectId,
    displayName: p.displayName,
    description: p.description ?? '',
    primarySourceId: p.primarySourceId ?? null,
    relatedSourceIds: [...(p.relatedSourceIds ?? [])],
    documentPatterns: [...(p.documentPatterns ?? [])],
  }));

  const body = {
    kind: PROFILE_KIND,
    schemaVersion: PROFILE_SCHEMA_VERSION,
    exportedAt: now().toISOString(),
    sources: outSources,
    projects: outProjects,
  };
  assertNoForbiddenKeys(body);
  return Object.freeze({ ...body, profileHash: hashOf(body) });
}

/**
 * 校验 Profile 结构（不检查 Vault 是否存在 —— 那是 dry-run 的事）。
 */
export function validateProfile(profile, { rawSize = null } = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw profileError(PROFILE_ERROR.INVALID, 'Profile 必须是对象');
  }

  // 1) 大小与深度上限（防 DoS / 恶意结构）
  if (rawSize !== null && rawSize > PROFILE_LIMITS.maxBytes) {
    throw profileError(PROFILE_ERROR.INVALID, `Profile 超过大小上限 ${PROFILE_LIMITS.maxBytes} 字节`);
  }
  if (measureDepth(profile) > PROFILE_LIMITS.maxDepth) {
    throw profileError(PROFILE_ERROR.INVALID, `Profile 嵌套深度超过上限 ${PROFILE_LIMITS.maxDepth}`);
  }

  assertNoForbiddenKeys(profile);
  if (profile.kind !== PROFILE_KIND) {
    throw profileError(PROFILE_ERROR.INVALID, `不是 Committee 知识 Profile（kind=${profile.kind}）`);
  }
  if (!Number.isInteger(profile.schemaVersion)) {
    throw profileError(PROFILE_ERROR.INVALID, 'schemaVersion 必须是整数');
  }
  if (profile.schemaVersion > PROFILE_SCHEMA_VERSION) {
    throw profileError(
      PROFILE_ERROR.UNSUPPORTED_SCHEMA,
      `Profile schema ${profile.schemaVersion} 高于本程序支持的 ${PROFILE_SCHEMA_VERSION}`,
    );
  }
  // 未知字段一律报错（不静默丢弃）
  const topAllowed = new Set(['kind', 'schemaVersion', 'exportedAt', 'sources', 'projects', 'profileHash']);
  for (const key of Object.keys(profile)) {
    if (!topAllowed.has(key)) {
      throw profileError(PROFILE_ERROR.UNKNOWN_FIELD, `Profile 含未知顶层字段：${key}`, { field: key });
    }
  }
  if (!Array.isArray(profile.sources) || !Array.isArray(profile.projects)) {
    throw profileError(PROFILE_ERROR.INVALID, 'sources / projects 必须是数组');
  }
  if (profile.sources.length > PROFILE_LIMITS.maxSources) {
    throw profileError(PROFILE_ERROR.INVALID, `sources 数量超过上限 ${PROFILE_LIMITS.maxSources}`);
  }
  if (profile.projects.length > PROFILE_LIMITS.maxProjects) {
    throw profileError(PROFILE_ERROR.INVALID, `projects 数量超过上限 ${PROFILE_LIMITS.maxProjects}`);
  }

  // 2) 字符串长度与非法字符
  const checkString = (value, label) => {
    if (typeof value !== 'string') return;
    if (value.length > PROFILE_LIMITS.maxStringLength) {
      throw profileError(PROFILE_ERROR.INVALID, `${label} 超过长度上限 ${PROFILE_LIMITS.maxStringLength}`);
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      throw profileError(PROFILE_ERROR.INVALID, `${label} 含控制字符`);
    }
  };
  const seenSourceIds = new Set();
  const seenProjectIds = new Set();
  for (const [i, src] of profile.sources.entries()) {
    for (const key of Object.keys(src)) {
      if (!SOURCE_FIELDS.includes(key)) {
        throw profileError(PROFILE_ERROR.UNKNOWN_FIELD, `sources[${i}] 含未知字段：${key}`, { field: key });
      }
    }
    for (const req of ['sourceId', 'sourceType', 'displayName', 'accessMode']) {
      if (typeof src[req] !== 'string' || src[req] === '') {
        throw profileError(PROFILE_ERROR.INVALID, `sources[${i}].${req} 必填`);
      }
      checkString(src[req], `sources[${i}].${req}`);
    }
    if (src.vaultName !== undefined && src.vaultName !== null) checkString(src.vaultName, `sources[${i}].vaultName`);
    if (seenSourceIds.has(src.sourceId)) {
      throw profileError(PROFILE_ERROR.INVALID, `重复的 sourceId：${src.sourceId}`);
    }
    seenSourceIds.add(src.sourceId);
    if (src.capabilities !== undefined) {
      if (typeof src.capabilities !== 'object' || src.capabilities === null || Array.isArray(src.capabilities)) {
        throw profileError(PROFILE_ERROR.INVALID, `sources[${i}].capabilities 必须是对象`);
      }
      if (Object.keys(src.capabilities).length > PROFILE_LIMITS.maxCapabilities) {
        throw profileError(PROFILE_ERROR.INVALID, `sources[${i}].capabilities 字段过多`);
      }
      for (const [capKey, capVal] of Object.entries(src.capabilities)) {
        if (!ALLOWED_CAPS.includes(capKey)) {
          throw profileError(PROFILE_ERROR.UNKNOWN_FIELD, `sources[${i}].capabilities 含未知字段：${capKey}`);
        }
        if (typeof capVal !== 'boolean') {
          throw profileError(PROFILE_ERROR.INVALID, `sources[${i}].capabilities.${capKey} 必须是布尔值`);
        }
      }
    }
  }
  for (const [i, pr] of profile.projects.entries()) {
    for (const key of Object.keys(pr)) {
      if (!PROJECT_FIELDS.includes(key)) {
        throw profileError(PROFILE_ERROR.UNKNOWN_FIELD, `projects[${i}] 含未知字段：${key}`, { field: key });
      }
    }
    if (typeof pr.projectId !== 'string' || pr.projectId === '') {
      throw profileError(PROFILE_ERROR.INVALID, `projects[${i}].projectId 必填`);
    }
    checkString(pr.projectId, `projects[${i}].projectId`);
    if (pr.displayName !== undefined) checkString(pr.displayName, `projects[${i}].displayName`);
    if (seenProjectIds.has(pr.projectId)) {
      throw profileError(PROFILE_ERROR.INVALID, `重复的 projectId：${pr.projectId}`);
    }
    seenProjectIds.add(pr.projectId);
    if (Array.isArray(pr.relatedSourceIds) && pr.relatedSourceIds.length > PROFILE_LIMITS.maxRelatedSources) {
      throw profileError(PROFILE_ERROR.INVALID, `projects[${i}].relatedSourceIds 过多`);
    }
    if (Array.isArray(pr.documentPatterns)) {
      if (pr.documentPatterns.length > PROFILE_LIMITS.maxDocumentPatterns) {
        throw profileError(PROFILE_ERROR.INVALID, `projects[${i}].documentPatterns 过多`);
      }
      for (const pat of pr.documentPatterns) {
        checkString(pat, `projects[${i}].documentPatterns`);
        // 路径穿越防护：pattern 只能是 Vault 内相对前缀
        if (typeof pat === 'string' && (pat.startsWith('/') || pat.includes('..') || pat.includes('\\'))) {
          throw profileError(PROFILE_ERROR.INVALID, `projects[${i}].documentPatterns 含非法路径前缀：${pat}`);
        }
      }
    }
  }
  // 校验 hash（若有）
  if (profile.profileHash !== undefined) {
    const { profileHash, ...body } = profile;
    if (hashOf(body) !== profileHash) {
      throw profileError(PROFILE_ERROR.HASH_MISMATCH, 'Profile 内容与 profileHash 不一致（可能被改动）');
    }
  }
  return true;
}

/**
 * 导入 dry-run：检查本机 Vault 是否存在/唯一、项目引用是否成立，
 * 并给出建议的降级结果。**不写入任何配置。**
 *
 * @param {object} input
 * @param {object} input.profile
 * @param {string[]} input.knownVaults 本机 CLI 已知的 Vault 名称
 */
export function importProfileDryRun({ profile, knownVaults = [] }) {
  validateProfile(profile);
  const known = new Set(knownVaults);
  const dupVaultNames = new Set();
  const counts = new Map();
  for (const v of knownVaults) counts.set(v, (counts.get(v) ?? 0) + 1);
  for (const [v, c] of counts) if (c > 1) dupVaultNames.add(v);

  const sources = [];
  for (const src of profile.sources) {
    const entry = {
      sourceId: src.sourceId,
      sourceType: src.sourceType,
      displayName: src.displayName,
      vaultName: src.vaultName ?? null,
      requestedAccessMode: src.accessMode,
      proposedAccessMode: 'read_only',
      proposedCapabilities: {
        read: src.capabilities?.read === true,
        search: src.capabilities?.search === true,
        backlinks: src.capabilities?.backlinks === true,
        create: false, append: false, update: false,
      },
      needsWriteConfirmation: src.accessMode === 'agent_write',
      status: 'ok',
      issues: [],
    };

    if (src.sourceType === 'obsidian_vault') {
      if (!src.vaultName) {
        entry.status = 'blocked';
        entry.issues.push('vaultName_missing');
      } else if (dupVaultNames.has(src.vaultName)) {
        entry.status = 'blocked';
        entry.issues.push('vault_ambiguous');
      } else if (!known.has(src.vaultName)) {
        entry.status = 'blocked';
        entry.issues.push('vault_not_found_on_this_device');
      }
    }
    if (entry.issues.length > 0) entry.status = 'blocked';
    sources.push(entry);
  }

  const okSourceIds = new Set(sources.filter((s) => s.status === 'ok').map((s) => s.sourceId));
  const projects = profile.projects.map((p) => {
    const issues = [];
    if (p.primarySourceId && !okSourceIds.has(p.primarySourceId)) issues.push('primary_source_unavailable');
    for (const rid of (p.relatedSourceIds ?? [])) {
      if (!okSourceIds.has(rid)) issues.push(`related_source_unavailable:${rid}`);
    }
    return {
      projectId: p.projectId,
      displayName: p.displayName,
      status: issues.length === 0 ? 'ok' : 'blocked',
      issues,
    };
  });

  const blocked = sources.filter((s) => s.status !== 'ok').length
    + projects.filter((p) => p.status !== 'ok').length;

  return Object.freeze({
    dryRun: true,
    applied: false,
    schemaVersion: profile.schemaVersion,
    sources: Object.freeze(sources),
    projects: Object.freeze(projects),
    summary: Object.freeze({
      sourceCount: sources.length,
      okSources: sources.filter((s) => s.status === 'ok').length,
      blockedSources: sources.filter((s) => s.status !== 'ok').length,
      writeSourcesNeedingConfirmation: sources.filter((s) => s.needsWriteConfirmation).length,
      projectsOk: projects.filter((p) => p.status === 'ok').length,
      blocked,
    }),
    note: 'dry-run 不修改任何本机配置；要应用必须逐项确认（--confirm-source / --allow-write）。',
  });
}

/**
 * 应用 Profile（必须已经 dry-run，并给出显式确认）。
 *
 * 默认把「ok」来源落成 read_only；`allowWrite` 中列出的 sourceId 才保留写能力。
 * 未被确认 / blocked 的来源不会被写入。
 */
export function applyProfile({ profile, dryRun, confirmSources = [], allowWrite = [] }) {
  validateProfile(profile);
  if (!dryRun || dryRun.dryRun !== true || !Array.isArray(dryRun.sources)) {
    throw profileError(PROFILE_ERROR.CONFIRMATION_REQUIRED, '必须先执行 dry-run 再应用（需要 dryRun 结果）');
  }
  if (!Array.isArray(confirmSources) || confirmSources.length === 0) {
    throw profileError(
      PROFILE_ERROR.CONFIRMATION_REQUIRED,
      '必须显式确认要启用的来源（--confirm-source <sourceId>）',
    );
  }
  const allowedWrite = new Set(allowWrite);

  const sources = [];
  for (const dr of dryRun.sources) {
    if (dr.status !== 'ok') continue;
    if (!confirmSources.includes(dr.sourceId)) continue;
    const src = profile.sources.find((s) => s.sourceId === dr.sourceId);
    if (!src) continue;
    const wantWrite = dr.needsWriteConfirmation && allowedWrite.has(dr.sourceId);
    sources.push({
      sourceId: src.sourceId,
      sourceType: src.sourceType,
      displayName: src.displayName,
      vaultName: src.vaultName ?? null,
      accessMode: wantWrite ? 'agent_write' : 'read_only',
      capabilities: wantWrite
        ? { ...dr.proposedCapabilities, ...(src.capabilities ?? {}) }
        : { ...dr.proposedCapabilities },
    });
  }

  const enabledIds = new Set(sources.map((s) => s.sourceId));
  const projects = profile.projects
    .filter((p) => p.primarySourceId === null || enabledIds.has(p.primarySourceId))
    .filter((p) => (p.relatedSourceIds ?? []).every((id) => enabledIds.has(id)))
    .map((p) => ({
      projectId: p.projectId,
      displayName: p.displayName,
      description: p.description ?? '',
      primarySourceId: p.primarySourceId ?? null,
      relatedSourceIds: [...(p.relatedSourceIds ?? [])],
      documentPatterns: [...(p.documentPatterns ?? [])],
    }));

  const config = { sources, projects };
  return Object.freeze({
    applied: true,
    config: Object.freeze(config),
    summary: Object.freeze({
      sourceCount: sources.length,
      writableSources: sources.filter((s) => s.accessMode === 'agent_write').length,
      projectCount: projects.length,
    }),
  });
}

// 知识来源注册表（POC-10）。
//
// 解决「文档在哪」：把 Obsidian Vault 与外部仓库引用登记成稳定的 Source ID。
// 不解决「知识属于谁」——那是 Knowledge Domain 的职责，两者不能混为一谈。
//
// 硬约束：
// 1. Source ID 只允许小写字母/数字/_/-，由 Committee 定义，不代表真实 Vault 名称。
// 2. 只接受显式配置；不扫描磁盘、不自动注册、不猜主 Vault。
// 3. 能力必须如实声明：不支持的能力写 false，不允许虚报。
// 4. 写入路径必须在 draftRoots / managedRoots 白名单内（前缀精确匹配）。
// 5. 外部仓库引用（external_repository）只有引用能力，不是 CLI 可操作来源。

import { cliError, OBSIDIAN_CLI_ERROR } from '../providers/obsidian-cli/obsidian-cli-errors.mjs';

export const SOURCE_REGISTRY_VERSION = 'poc-10-source-registry-v1';
export const SOURCE_TYPE = Object.freeze({
  OBSIDIAN_VAULT: 'obsidian_vault',
  EXTERNAL_REPOSITORY: 'external_repository',
});
export const ACCESS_MODE = Object.freeze({ READ_ONLY: 'read_only', AGENT_WRITE: 'agent_write' });

const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;

function sourceError(message, code = OBSIDIAN_CLI_ERROR.ARG_INVALID, details = null) {
  return cliError(code, message, details);
}

function normalizeRoot(root) {
  const r = String(root ?? '').trim();
  if (r === '') return null;
  if (r.includes('\\') || r.startsWith('/') || /^[A-Za-z]:/.test(r)) {
    throw sourceError(`写入根必须是 Vault 内相对路径：${r}`);
  }
  const segments = r.split('/').filter((s) => s !== '');
  if (segments.some((s) => s === '.' || s === '..')) {
    throw sourceError(`写入根不允许 . / ..：${r}`);
  }
  return `${segments.join('/')}/`;
}

/** 路径是否落在某个根下（前缀 + 边界匹配，防 `98-Agent-Drafts-evil/`）。 */
export function isPathUnderRoot(path, root) {
  const p = String(path ?? '');
  const r = String(root ?? '');
  if (r === '' || p === '') return false;
  if (!p.startsWith(r)) return false;
  const rest = p.slice(r.length);
  return rest !== '' && !rest.startsWith('/');
}

/**
 * 创建来源注册表。
 *
 * @param {object} [options]
 * @param {object[]} [options.sources] 来源描述数组
 * @param {object[]} [options.projects] 项目描述数组
 */
export function createSourceRegistry({ sources = [], projects = [] } = {}) {
  const byId = new Map();
  const projectById = new Map();

  function registerSource(input) {
    if (!input || typeof input !== 'object') throw sourceError('来源描述必须是对象');
    const sourceId = String(input.sourceId ?? '');
    if (!SOURCE_ID_PATTERN.test(sourceId)) {
      throw sourceError(`sourceId 不合规（小写字母/数字/_/-，3-64 位）：${sourceId}`);
    }
    if (byId.has(sourceId)) throw sourceError(`来源重复注册：${sourceId}`);

    const sourceType = input.sourceType ?? SOURCE_TYPE.OBSIDIAN_VAULT;
    if (!Object.values(SOURCE_TYPE).includes(sourceType)) {
      throw sourceError(`未知来源类型：${sourceType}`);
    }
    const accessMode = input.accessMode ?? ACCESS_MODE.READ_ONLY;
    if (!Object.values(ACCESS_MODE).includes(accessMode)) {
      throw sourceError(`未知访问模式：${accessMode}`);
    }

    const capsIn = input.capabilities ?? {};
    const isObsidian = sourceType === SOURCE_TYPE.OBSIDIAN_VAULT;

    if (isObsidian) {
      if (typeof input.vaultName !== 'string' || input.vaultName.trim() === '') {
        throw sourceError(`Obsidian 来源必须给出 vaultName（CLI 的精确 Vault 名）：${sourceId}`);
      }
    } else if (typeof input.referenceUrl !== 'string' || input.referenceUrl.trim() === '') {
      throw sourceError(`外部引用来源必须给出 referenceUrl：${sourceId}`);
    }

    // 外部引用不可能是 CLI 可写来源
    const capabilities = Object.freeze({
      read: isObsidian ? capsIn.read !== false : capsIn.read === true,
      search: isObsidian ? capsIn.search !== false : false,
      backlinks: isObsidian ? capsIn.backlinks !== false : false,
      create: isObsidian && accessMode === ACCESS_MODE.AGENT_WRITE && capsIn.create === true,
      append: isObsidian && accessMode === ACCESS_MODE.AGENT_WRITE && capsIn.append === true,
      update: isObsidian && accessMode === ACCESS_MODE.AGENT_WRITE && capsIn.update === true,
    });

    const writePolicy = Object.freeze({
      draftRoots: Object.freeze((input.writePolicy?.draftRoots ?? ['98-Agent-Drafts/'])
        .map(normalizeRoot).filter(Boolean)),
      managedRoots: Object.freeze((input.writePolicy?.managedRoots ?? ['06-Logs/Agent-Reports/'])
        .map(normalizeRoot).filter(Boolean)),
      forbiddenPropertyNames: Object.freeze([...(input.writePolicy?.forbiddenPropertyNames ?? [])]),
    });

    const record = Object.freeze({
      sourceId,
      sourceType,
      displayName: String(input.displayName ?? sourceId),
      vaultName: isObsidian ? String(input.vaultName) : null,
      referenceUrl: isObsidian ? null : String(input.referenceUrl),
      enabled: input.enabled !== false,
      accessMode,
      capabilities,
      writePolicy,
      projectIds: Object.freeze([...(input.projectIds ?? [])].map(String)),
    });
    byId.set(sourceId, record);
    return record;
  }

  function get(sourceId) {
    return byId.get(sourceId) ?? null;
  }

  function requireSource(sourceId) {
    const s = byId.get(sourceId);
    if (!s) throw sourceError(`未注册的知识来源：${String(sourceId)}`, OBSIDIAN_CLI_ERROR.VAULT_UNKNOWN);
    if (!s.enabled) throw sourceError(`来源已禁用：${sourceId}`, OBSIDIAN_CLI_ERROR.VAULT_UNKNOWN);
    return s;
  }

  function list() {
    return [...byId.values()].map(sanitize);
  }

  function registerProject(input) {
    const projectId = String(input?.projectId ?? '');
    if (!PROJECT_ID_PATTERN.test(projectId)) {
      throw sourceError(`projectId 不合规：${projectId}`);
    }
    if (projectById.has(projectId)) throw sourceError(`项目重复注册：${projectId}`);
    const record = Object.freeze({
      projectId,
      displayName: String(input.displayName ?? projectId),
      description: String(input.description ?? ''),
      primarySourceId: input.primarySourceId ? String(input.primarySourceId) : null,
      relatedSourceIds: Object.freeze([...(input.relatedSourceIds ?? [])].map(String)),
      // 图谱用：属于该项目的文档路径前缀（默认空 → 不自动归属）
      documentPatterns: Object.freeze([...(input.documentPatterns ?? [])].map(String)),
      status: String(input.status ?? 'active'),
      createdAt: input.createdAt ?? null,
    });
    // 校验引用的来源存在
    for (const sid of [record.primarySourceId, ...record.relatedSourceIds]) {
      if (sid && !byId.has(sid)) throw sourceError(`项目 ${projectId} 引用了未注册来源：${sid}`);
    }
    projectById.set(projectId, record);
    return record;
  }

  function listProjects() { return [...projectById.values()]; }
  function getProject(projectId) { return projectById.get(projectId) ?? null; }
  function projectsOfSource(sourceId) {
    return [...projectById.values()].filter(
      (p) => p.primarySourceId === sourceId || p.relatedSourceIds.includes(sourceId),
    );
  }

  /** 对外展示：去掉一切本机路径类字段（结构上本来就没有）。 */
  function sanitize(s) {
    return {
      sourceId: s.sourceId,
      sourceType: s.sourceType,
      displayName: s.displayName,
      vaultName: s.vaultName,
      referenceUrl: s.referenceUrl,
      enabled: s.enabled,
      accessMode: s.accessMode,
      capabilities: { ...s.capabilities },
      projectIds: [...s.projectIds],
    };
  }

  for (const s of sources) registerSource(s);
  for (const p of projects) registerProject(p);

  return Object.freeze({
    version: SOURCE_REGISTRY_VERSION,
    registerSource,
    registerProject,
    get,
    requireSource,
    list,
    listProjects,
    getProject,
    projectsOfSource,
  });
}

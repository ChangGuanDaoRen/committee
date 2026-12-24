// 知识来源服务（POC-10）。
//
// 统一知识管理层的核心：把 Source Registry（文档在哪）+ Obsidian CLI Adapter
// （怎么读怎么写）+ Change Proposal（怎么安全改用户笔记）合在一起。
//
// 硬约束：
// 1. 所有 Vault 读写只经 Obsidian 官方 CLI（adapter），本文件不做任何 fs 访问。
// 2. 写入路径必须落在来源声明的 draftRoots / managedRoots 内（前缀 + 边界匹配）。
// 3. 创建不覆盖：已存在直接拒绝。
// 4. 修改现有文档一律走提案：绑定 baseContentHash，应用前重新读取比对。
// 5. 内容超限（命令行长度）直接拒绝，不截断、不分块、不绕过 CLI。
// 6. 返回值不含宿主机绝对路径。

import crypto from 'node:crypto';
import { knowledgeError, KNOWLEDGE_ERROR } from '../knowledge-errors.mjs';
import { ACCESS_MODE, SOURCE_TYPE, isPathUnderRoot } from './source-registry.mjs';
import { MAX_OBSIDIAN_CLI_WRITE_BYTES } from '../providers/obsidian-cli/obsidian-cli-command-policy.mjs';

export const PROPOSAL_STATUS = Object.freeze([
  'pending', 'approved', 'applied', 'stale', 'failed', 'withdrawn',
]);

function sha256(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex');
}

function newProposalId() {
  return `prp-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 创建知识来源服务。
 *
 * @param {object} deps
 * @param {object} deps.sourceRegistry 来源注册表
 * @param {object|null} deps.adapter Obsidian CLI Adapter（未配置时为 null）
 * @param {object} deps.knowledgeStore Knowledge Store（提案持久化）
 * @param {function} [deps.now]
 */
export function createKnowledgeSourceService({
  sourceRegistry, adapter = null, knowledgeStore, now = () => Date.now(),
}) {
  function requireAdapter() {
    if (!adapter) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.CLI_FAILURE,
        '未配置 Obsidian CLI 适配器：知识来源功能不可用（不退化到文件系统读写）',
      );
    }
    return adapter;
  }

  function requireVaultSource(sourceId) {
    const source = sourceRegistry.requireSource(sourceId);
    if (source.sourceType !== SOURCE_TYPE.OBSIDIAN_VAULT) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_NOT_WRITABLE,
        `来源 ${sourceId} 不是 Obsidian Vault（外部仓库引用只有引用能力）`,
        { sourceId, sourceType: source.sourceType },
      );
    }
    return source;
  }

  function assertWritePath(source, path, { kind }) {
    if (source.accessMode !== ACCESS_MODE.AGENT_WRITE) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_WRITE_DENIED,
        `来源 ${source.sourceId} 为只读，不允许写入`,
        { sourceId: source.sourceId },
      );
    }
    const capability = kind === 'append' ? source.capabilities.append : source.capabilities.create;
    if (capability !== true) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_WRITE_DENIED,
        `来源 ${source.sourceId} 未声明 ${kind} 能力`,
        { sourceId: source.sourceId, kind },
      );
    }
    const roots = kind === 'append'
      ? [...source.writePolicy.managedRoots]
      : [...source.writePolicy.draftRoots, ...source.writePolicy.managedRoots];
    if (!roots.some((root) => isPathUnderRoot(path, root))) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_PATH_NOT_ALLOWED,
        `路径不在允许的写入根内：${path}（允许：${roots.join(', ')}）`,
        { sourceId: source.sourceId, path, roots },
      );
    }
    return true;
  }

  function assertPayloadSize(content) {
    const bytes = Buffer.byteLength(String(content ?? ''), 'utf8');
    if (bytes > MAX_OBSIDIAN_CLI_WRITE_BYTES) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.CONTENT_TOO_LARGE,
        `内容 ${bytes} 字节超过 CLI 写入上限 ${MAX_OBSIDIAN_CLI_WRITE_BYTES}（不截断，不绕过 CLI）`,
        { bytes, limit: MAX_OBSIDIAN_CLI_WRITE_BYTES },
      );
    }
    return bytes;
  }

  // ---- 来源状态 ----

  function listSources() {
    return sourceRegistry.list();
  }

  async function getSourceStatus(sourceId) {
    const source = sourceRegistry.requireSource(sourceId);
    const status = {
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      displayName: source.displayName,
      accessMode: source.accessMode,
      capabilities: { ...source.capabilities },
      projectIds: [...source.projectIds],
      cli: null,
      vault: null,
    };
    if (source.sourceType === SOURCE_TYPE.OBSIDIAN_VAULT && adapter) {
      const cli = await adapter.getStatus();
      status.cli = {
        state: cli.state,
        cliVersion: cli.cliVersion,
        commandCount: cli.commandCount,
      };
      try {
        await adapter.vaultCatalog.resolveVault({ vaultName: source.vaultName });
        status.vault = { resolved: true, name: source.vaultName };
      } catch (error) {
        status.vault = {
          resolved: false,
          name: source.vaultName,
          reason: String(error?.code ?? error?.message),
        };
      }
    }
    return status;
  }

  async function listVaults() {
    if (!adapter) return { available: false, vaults: [] };
    const vaults = await adapter.listVaults();
    return { available: true, vaults };
  }

  // ---- 只读 ----

  async function listDocuments({ sourceId, folder = null, ext = 'md' }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    const entries = await a.listFiles({ vault: source.vaultName, folder, ext });
    return entries.map((e) => ({ sourceId, path: e.path }));
  }

  async function getDocument({ sourceId, path }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    const doc = await a.readDocument({ vault: source.vaultName, path });
    const info = await a.fileInfo({ vault: source.vaultName, path }).catch(() => null);
    const props = await a.listProperties({ vault: source.vaultName, path })
      .catch(() => ({ properties: [] }));
    return {
      sourceId,
      path,
      content: doc.content,
      contentHash: doc.contentHash,
      bytes: doc.bytes,
      title: info?.name ?? path.split('/').pop(),
      modifiedAt: info?.modified ? new Date(Number(info.modified)).toISOString() : null,
      properties: props.properties.map((p) => ({ name: p.name ?? null, type: p.type ?? null })),
    };
  }

  /**
   * 图谱用的最小元数据（标签、别名）。
   *
   * 来源：CLI 读回的正文里解析 frontmatter —— 只做字符串切分，
   * 不解析 wikilink（链接一律以 CLI 的 links/backlinks 结果为准）。
   */
  async function getDocumentGraphMeta({ sourceId, path }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    const doc = await a.readDocument({ vault: source.vaultName, path });
    const info = await a.fileInfo({ vault: source.vaultName, path }).catch(() => null);
    const fm = parseFrontmatterList(doc.content);
    return {
      sourceId,
      path,
      title: info?.name ?? path.split('/').pop().replace(/\.md$/, ''),
      contentHash: doc.contentHash,
      modifiedAt: info?.modified ? new Date(Number(info.modified)).toISOString() : null,
      tags: fm.tags,
      aliases: fm.aliases,
    };
  }

  async function searchDocuments({
    sourceId, query, folder = null, limit = 50, caseSensitive = false,
  }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    const r = await a.search({
      vault: source.vaultName, query, path: folder, limit, caseSensitive,
    });
    return {
      sourceId,
      query,
      results: r.results.slice(0, Math.max(1, Math.min(200, Number(limit) || 50))),
      confidence: r.confidence,
      empty: r.empty,
    };
  }

  async function getBacklinks({ sourceId, path }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    const r = await a.backlinks({ vault: source.vaultName, path });
    return { sourceId, path, results: r.results };
  }

  async function getOutgoingLinks({ sourceId, path }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    const links = await a.outgoingLinks({ vault: source.vaultName, path });
    return { sourceId, path, results: links };
  }

  async function getUnresolvedLinks({ sourceId }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    const r = await a.unresolvedLinks({ vault: source.vaultName });
    return { sourceId, results: r.results, confidence: r.confidence };
  }

  async function getOrphanDocuments({ sourceId }) {
    const source = requireVaultSource(sourceId);
    const a = requireAdapter();
    return { sourceId, results: await a.orphanDocuments({ vault: source.vaultName }) };
  }

  // ---- 项目 ----

  function listProjects() {
    return sourceRegistry.listProjects();
  }

  function getProject(projectId) {
    const project = sourceRegistry.getProject(projectId);
    if (!project) {
      throw knowledgeError(KNOWLEDGE_ERROR.SOURCE_NOT_FOUND, `项目不存在：${projectId}`, { projectId });
    }
    return project;
  }

  async function searchProjectDocuments({ projectId, query, limit = 50, allowedSourceIds = null }) {
    const project = getProject(projectId);
    const allSourceIds = [project.primarySourceId, ...project.relatedSourceIds].filter(Boolean);
    // 调用方必须传入当前主体被授权的来源；未传时按「无授权」处理（fail-closed）
    const allowed = new Set(allowedSourceIds ?? []);
    const sourceIds = allSourceIds.filter((id) => allowed.has(id));
    const out = [];
    for (const sourceId of sourceIds) {
      out.push(await searchDocuments({ sourceId, query, limit }));
    }
    return { projectId, perSource: out, skippedSourceIds: allSourceIds.filter((id) => !allowed.has(id)) };
  }

  // ---- 写入 ----

  async function createDocument({ sourceId, path, content }) {
    const source = requireVaultSource(sourceId);
    assertWritePath(source, path, { kind: 'create' });
    assertPayloadSize(content);
    const a = requireAdapter();
    return a.createDocument({ vault: source.vaultName, path, content });
  }

  async function appendDocument({ sourceId, path, content }) {
    const source = requireVaultSource(sourceId);
    assertWritePath(source, path, { kind: 'append' });
    assertPayloadSize(content);
    const a = requireAdapter();
    return a.appendDocument({ vault: source.vaultName, path, content });
  }

  // ---- 变更提案（CAS）----

  async function proposeDocumentUpdate({
    sourceId, path, content, reason = '', actorRef, runId = null,
  }) {
    const source = requireVaultSource(sourceId);
    assertPayloadSize(content);
    if (!source.capabilities.update) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_WRITE_DENIED,
        `来源 ${sourceId} 未声明 update 能力`,
        { sourceId },
      );
    }
    const a = requireAdapter();
    // 提案前必须读到当前内容：baseContentHash 是后续 CAS 的依据
    const current = await a.readDocument({ vault: source.vaultName, path });
    const proposal = knowledgeStore.createProposal({
      proposalId: newProposalId(),
      sourceId,
      relativePath: path,
      baseContentHash: current.contentHash,
      proposedContentHash: sha256(content),
      proposedContent: String(content),
      contentSize: Buffer.byteLength(String(content), 'utf8'),
      reason,
      actorRef: String(actorRef ?? 'unknown'),
      runId,
      createdAt: new Date(now()).toISOString(),
    });
    return proposal;
  }

  function listProposals({ status = null, sourceId = null, limit = 50 } = {}) {
    if (status !== null && !PROPOSAL_STATUS.includes(status)) {
      throw knowledgeError(KNOWLEDGE_ERROR.INVALID_INPUT, `不支持的提案状态：${status}`);
    }
    return knowledgeStore.listProposals({ status, sourceId, limit });
  }

  function getProposal(proposalId) {
    const p = knowledgeStore.getProposal(proposalId);
    if (!p) {
      throw knowledgeError(KNOWLEDGE_ERROR.PROPOSAL_NOT_FOUND, `提案不存在：${proposalId}`, { proposalId });
    }
    return p;
  }

  function approveProposal({ proposalId, approvedBy }) {
    getProposal(proposalId);
    const updated = knowledgeStore.markProposalApproved(proposalId, {
      approvedBy: String(approvedBy ?? 'unknown'),
      at: new Date(now()).toISOString(),
    });
    if (!updated) {
      throw knowledgeError(
        KNOWLEDGE_ERROR.PROPOSAL_NOT_APPROVED,
        `提案当前状态不允许批准：${proposalId}`,
        { proposalId },
      );
    }
    return updated;
  }

  async function applyProposal({ proposalId }) {
    const proposal = getProposal(proposalId);
    if (proposal.status === 'applied') {
      throw knowledgeError(
        KNOWLEDGE_ERROR.PROPOSAL_ALREADY_APPLIED,
        `提案已应用：${proposalId}`,
        { proposalId },
      );
    }
    if (proposal.status !== 'approved') {
      throw knowledgeError(
        KNOWLEDGE_ERROR.PROPOSAL_NOT_APPROVED,
        `提案未获批准，拒绝应用：${proposalId}（当前 ${proposal.status}）`,
        { proposalId, status: proposal.status },
      );
    }

    const source = requireVaultSource(proposal.sourceId);
    const a = requireAdapter();

    // CAS：重新读取当前内容，必须与提案的 baseContentHash 一致
    const current = await a.readDocument({ vault: source.vaultName, path: proposal.relativePath });
    if (current.contentHash !== proposal.baseContentHash) {
      knowledgeStore.markProposalProblem(proposalId, {
        status: 'stale',
        error: `baseContentHash 不匹配：期望 ${proposal.baseContentHash.slice(0, 12)}，`
          + `实际 ${current.contentHash.slice(0, 12)}`,
      });
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_VERSION_CONFLICT,
        `文档已被修改，拒绝覆盖：${proposal.relativePath}（请重新读取后重新提案）`,
        {
          proposalId,
          sourceId: proposal.sourceId,
          baseContentHash: proposal.baseContentHash,
          actualContentHash: current.contentHash,
        },
      );
    }

    let writeResult;
    try {
      writeResult = await a.replaceDocumentContent({
        vault: source.vaultName,
        path: proposal.relativePath,
        content: proposal.proposedContent,
        allowInternal: true,
      });
    } catch (error) {
      knowledgeStore.markProposalProblem(proposalId, {
        status: 'failed',
        error: String(error?.code ?? error?.message ?? error),
      });
      throw error;
    }

    // 写入后重新读取验证 Hash（不信任写入回执）
    const after = await a.readDocument({ vault: source.vaultName, path: proposal.relativePath });
    if (after.contentHash !== proposal.proposedContentHash) {
      knowledgeStore.markProposalProblem(proposalId, {
        status: 'failed',
        error: `写入后 Hash 不符：期望 ${proposal.proposedContentHash.slice(0, 12)}，`
          + `实际 ${after.contentHash.slice(0, 12)}`,
      });
      throw knowledgeError(
        KNOWLEDGE_ERROR.SOURCE_VERSION_CONFLICT,
        `写入后校验失败：${proposal.relativePath}（记录为失败，不重试）`,
        { proposalId, expected: proposal.proposedContentHash, actual: after.contentHash },
      );
    }

    const applied = knowledgeStore.markProposalApplied(proposalId, {
      appliedHash: after.contentHash,
      at: new Date(now()).toISOString(),
    });
    return {
      applied: true,
      proposalId,
      sourceId: proposal.sourceId,
      path: proposal.relativePath,
      beforeHash: writeResult.beforeHash,
      afterHash: after.contentHash,
      verified: true,
      status: applied?.status ?? 'applied',
    };
  }

  return Object.freeze({
    listSources,
    getSourceStatus,
    listVaults,
    listDocuments,
    getDocument,
    getDocumentGraphMeta,
    searchDocuments,
    getBacklinks,
    getOutgoingLinks,
    getUnresolvedLinks,
    getOrphanDocuments,
    listProjects,
    getProject,
    searchProjectDocuments,
    createDocument,
    appendDocument,
    proposeDocumentUpdate,
    listProposals,
    getProposal,
    approveProposal,
    applyProposal,
  });
}


/** 极简 frontmatter 解析：只取 tags / aliases 两个字段。 */
function parseFrontmatterList(content) {
  const text = String(content ?? '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { tags: [], aliases: [] };
  const out = { tags: [], aliases: [] };
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    if (key !== 'tags' && key !== 'aliases' && key !== 'tag' && key !== 'alias') continue;
    const raw = line.slice(idx + 1).trim();
    let values = [];
    if (raw.startsWith('[') && raw.endsWith(']')) {
      values = raw.slice(1, -1).split(',').map((v) => v.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else if (raw !== '') {
      values = [raw.replace(/^["']|["']$/g, '')];
    }
    const bucket = (key === 'tags' || key === 'tag') ? 'tags' : 'aliases';
    for (const v of values) if (!out[bucket].includes(v)) out[bucket].push(v);
  }
  return out;
}

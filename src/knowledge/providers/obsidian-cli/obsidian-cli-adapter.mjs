// Obsidian CLI Adapter（POC-10）。
//
// 职责：把「Agent 想做的知识操作」翻译成**确定性 CLI 命令**，并保证：
//   1. 每条 vault 内命令都显式 vault=（不依赖活动 Vault / 活动文件）
//   2. 文件定位一律 path=<精确相对路径>，不用 file= 名称匹配
//   3. 命令与参数先过 Command Policy（白名单 + 参数校验）
//   4. 写操作必须显式 allowWrite，覆盖写还必须显式 allowInternal
//   5. 写入后重新读取并校验 Hash
//   6. 不返回宿主机绝对路径
//
// 不做的事：直接 fs 读写 Vault、自动安装/更新 Obsidian、修改 .obsidian、
// 修改插件/主题、删除或移动文件、eval、任意 command id。

import crypto from 'node:crypto';
import { cliError, OBSIDIAN_CLI_ERROR } from './obsidian-cli-errors.mjs';
import { buildArgv, validateRelativePath } from './obsidian-cli-command-policy.mjs';
import {
  parseCliOutput, parseKeyValueTsv, parseLinksText,
} from './obsidian-cli-output-parser.mjs';
import { createObsidianCliRunner } from './obsidian-cli-runner.mjs';
import { createCapabilityProbe } from './obsidian-cli-capabilities.mjs';
import { createObsidianVaultCatalog } from './obsidian-cli-vault-registry.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex');
}

/** 把搜索/链接类结果归一化成 {path, ...} 列表，不伪造字段。 */
function normalizePathList(data) {
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const item of data) {
    if (typeof item === 'string') {
      out.push({ path: item });
      continue;
    }
    if (item && typeof item === 'object') {
      const p = item.path ?? item.file ?? item.link ?? item.target ?? null;
      if (typeof p === 'string') out.push({ ...item, path: p });
    }
  }
  return out;
}

/**
 * 创建 Obsidian CLI Adapter。
 *
 * @param {object} [deps]
 * @param {object} [deps.runner]
 * @param {object} [deps.capabilities]
 * @param {object} [deps.vaultCatalog]
 */
export function createObsidianCliAdapter({ runner, capabilities, vaultCatalog } = {}) {
  const effectiveRunner = runner ?? createObsidianCliRunner();
  const caps = capabilities ?? createCapabilityProbe({ runner: effectiveRunner });
  const vaults = vaultCatalog ?? createObsidianVaultCatalog({ runner: effectiveRunner });

  /** 通用执行：先校验 argv，再跑，再解析。 */
  async function exec({
    command, vault = null, args = {}, flags = [], internals = [],
    allowWrite = false, allowInternal = false, format = null, expect = 'auto', positional = null,
  }) {
    const { argv } = buildArgv({
      command, vault, args, flags, internals, allowWrite, allowInternal, positional,
    });
    const out = await effectiveRunner.run(argv);
    return {
      stdout: out.stdout,
      stderr: out.stderr,
      durationMs: out.durationMs,
      parsed: parseCliOutput({ command, stdout: out.stdout, format, expect }),
    };
  }

  /** 解析并精确确认 Vault（存在且唯一）。 */
  async function resolveVault(vaultName) {
    return vaults.resolveVault({ vaultName });
  }

  async function assertReady() {
    return caps.assertReady();
  }

  /** 能力状态（含版本、命令支持、Vault 数）；不含路径。 */
  async function getStatus() {
    const probe = await caps.probe();
    return {
      state: probe.state,
      probedAt: probe.probedAt,
      cliVersion: probe.version?.cliVersion ?? null,
      installerVersion: probe.version?.installerVersion ?? null,
      commandCount: probe.commandCount,
      vaultsReadable: probe.vaultsReadable,
      vaultCount: probe.vaultCount,
      missingRequired: [...probe.missingRequired],
      // CLI 确实支持但本系统禁止的命令（记录事实，不代表放行）
      forbiddenCommandsPresent: [...probe.forbiddenCommandsPresent],
    };
  }

  /** 列出 CLI 已知 Vault 名称（不含路径）。 */
  async function listVaults() {
    return vaults.listVaults();
  }

  async function vaultInfo({ vault }) {
    await resolveVault(vault);
    const r = await exec({ command: 'vault', vault, expect: 'text' });
    const kv = parseKeyValueTsv(r.stdout);
    // 只返回非路径信息
    return {
      name: kv.name ?? vault,
      files: kv.files ?? null,
      folders: kv.folders ?? null,
      size: kv.size ?? null,
    };
  }

  async function listFiles({ vault, folder = null, ext = null, totalOnly = false }) {
    await resolveVault(vault);
    const args = {};
    if (folder !== null) args.folder = validateRelativePath(folder);
    if (ext !== null) args.ext = String(ext).replace(/^\./, '');
    const flags = totalOnly ? ['total'] : [];
    const r = await exec({ command: 'files', vault, args, flags, expect: 'text' });
    if (totalOnly) return { total: Number(r.stdout.trim()) || 0 };
    return r.stdout.replace(/\r\n/g, '\n').split('\n')
      .map((l) => l.trim()).filter((l) => l !== '')
      // 防御：只接受 vault 内相对路径形态
      .filter((l) => !l.startsWith('/') && !/^[A-Za-z]:/.test(l))
      .map((p) => ({ path: p }));
  }

  async function readDocument({ vault, path }) {
    await resolveVault(vault);
    const r = await exec({
      command: 'read', vault, args: { path: validateRelativePath(path) }, expect: 'text',
    });
    return { path, content: r.stdout, contentHash: sha256(r.stdout), bytes: Buffer.byteLength(r.stdout, 'utf8') };
  }

  async function search({
    vault, query, path = null, limit = null, caseSensitive = false,
  }) {
    await resolveVault(vault);
    const args = { query: String(query ?? ''), format: 'json' };
    if (path !== null) args.path = validateRelativePath(path);
    if (limit !== null) args.limit = String(limit);
    const flags = caseSensitive ? ['case'] : [];
    const r = await exec({ command: 'search', vault, args, flags, format: 'json', expect: 'json' });
    return {
      empty: r.parsed.empty,
      confidence: r.parsed.parseConfidence,
      results: normalizePathList(r.parsed.data),
      raw: r.parsed.parseConfidence === 'raw' ? r.stdout : null,
    };
  }

  async function backlinks({ vault, path, format = 'json' }) {
    await resolveVault(vault);
    const r = await exec({
      command: 'backlinks', vault, args: { path: validateRelativePath(path), format },
      format, expect: format,
    });
    return { results: normalizePathList(r.parsed.data), confidence: r.parsed.parseConfidence, empty: r.parsed.empty };
  }

  async function outgoingLinks({ vault, path }) {
    await resolveVault(vault);
    const r = await exec({ command: 'links', vault, args: { path: validateRelativePath(path) }, expect: 'text' });
    return parseLinksText(r.stdout);
  }

  async function unresolvedLinks({ vault }) {
    await resolveVault(vault);
    const r = await exec({ command: 'unresolved', vault, args: { format: 'json' }, format: 'json', expect: 'json' });
    if (r.parsed.parseConfidence === 'raw') {
      // 无法结构化时如实返回文本行，不伪造字段
      return { results: r.parsed.data.map((line) => ({ text: String(line) })), confidence: 'raw' };
    }
    return { results: r.parsed.data ?? [], confidence: r.parsed.parseConfidence };
  }

  async function orphanDocuments({ vault }) {
    await resolveVault(vault);
    const r = await exec({ command: 'orphans', vault, expect: 'text' });
    return r.stdout.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter((l) => l !== '')
      .map((p) => ({ path: p }));
  }

  async function deadendDocuments({ vault }) {
    await resolveVault(vault);
    const r = await exec({ command: 'deadends', vault, expect: 'text' });
    return r.stdout.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter((l) => l !== '')
      .map((p) => ({ path: p }));
  }

  async function listTags({ vault }) {
    await resolveVault(vault);
    const r = await exec({ command: 'tags', vault, args: { format: 'json' }, format: 'json', expect: 'json' });
    return { tags: r.parsed.data ?? [], empty: r.parsed.empty };
  }

  async function listProperties({ vault, path = null }) {
    await resolveVault(vault);
    const args = { format: 'json' };
    if (path !== null) args.path = validateRelativePath(path);
    const r = await exec({ command: 'properties', vault, args, format: 'json', expect: 'json' });
    if (r.parsed.parseConfidence === 'raw') {
      return { properties: [], confidence: 'raw', raw: r.stdout };
    }
    return { properties: r.parsed.data ?? [], confidence: r.parsed.parseConfidence };
  }

  async function outline({ vault, path }) {
    await resolveVault(vault);
    const r = await exec({
      command: 'outline', vault, args: { path: validateRelativePath(path), format: 'json' },
      format: 'json', expect: 'json',
    });
    return { headings: r.parsed.data ?? [], empty: r.parsed.empty };
  }

  async function fileInfo({ vault, path }) {
    await resolveVault(vault);
    const r = await exec({ command: 'file', vault, args: { path: validateRelativePath(path) }, expect: 'text' });
    const kv = parseKeyValueTsv(r.stdout);
    return {
      path: kv.path ?? path,
      name: kv.name ?? null,
      extension: kv.extension ?? null,
      size: kv.size ?? null,
      created: kv.created ?? null,
      modified: kv.modified ?? null,
    };
  }

  /** 内部：路径是否已存在（用 files 列表精确匹配，不依赖 CLI 对缺失文件的错误行为）。 */
  async function documentExists({ vault, path }) {
    const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
    const entries = await listFiles({ vault, folder });
    return entries.some((e) => e.path === path);
  }

  /**
   * 创建文档（不覆盖）。
   *
   * 已存在 → DOCUMENT_EXISTS（调用方不得静默改用覆盖）。
   */
  async function createDocument({ vault, path, content }) {
    await resolveVault(vault);
    validateRelativePath(path);
    if (await documentExists({ vault, path })) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.DOCUMENT_EXISTS,
        `文档已存在，拒绝覆盖：${path}`,
        { path },
      );
    }
    await exec({
      command: 'create', vault,
      args: { path, content: String(content ?? '') },
      allowWrite: true,
    });
    const after = await readDocument({ vault, path });
    return {
      path,
      created: true,
      expectedHash: sha256(content ?? ''),
      actualHash: after.contentHash,
      verified: after.contentHash === sha256(content ?? ''),
      bytes: after.bytes,
    };
  }

  /** 追加内容（文件必须已存在）。 */
  async function appendDocument({ vault, path, content, heading = null }) {
    await resolveVault(vault);
    validateRelativePath(path);
    if (!(await documentExists({ vault, path }))) {
      throw cliError(OBSIDIAN_CLI_ERROR.DOCUMENT_MISSING, `文档不存在：${path}`, { path });
    }
    const before = await readDocument({ vault, path });
    const args = { path, content: String(content ?? '') };
    if (heading !== null) args.heading = String(heading);
    await exec({ command: 'append', vault, args, allowWrite: true });
    const after = await readDocument({ vault, path });
    const appended = after.content.length > before.content.length;
    return {
      path,
      appended,
      beforeHash: before.contentHash,
      afterHash: after.contentHash,
      verified: appended && after.contentHash !== before.contentHash,
    };
  }

  /** 前置内容（文件必须已存在）。 */
  async function prependDocument({ vault, path, content }) {
    await resolveVault(vault);
    validateRelativePath(path);
    if (!(await documentExists({ vault, path }))) {
      throw cliError(OBSIDIAN_CLI_ERROR.DOCUMENT_MISSING, `文档不存在：${path}`, { path });
    }
    const before = await readDocument({ vault, path });
    await exec({
      command: 'prepend', vault, args: { path, content: String(content ?? '') }, allowWrite: true,
    });
    const after = await readDocument({ vault, path });
    return { path, beforeHash: before.contentHash, afterHash: after.contentHash, changed: before.contentHash !== after.contentHash };
  }

  /**
   * 整体替换内容（**仅供修改提案应用内部使用**）。
   *
   * 普通调用方无法传 allowInternal：只有提案服务在完成审批与 CAS 之后调用。
   * 仍然要求文件已存在，并返回前后 Hash 供上层验证。
   */
  async function replaceDocumentContent({ vault, path, content, allowInternal = false }) {
    if (allowInternal !== true) {
      throw cliError(
        OBSIDIAN_CLI_ERROR.WRITE_NOT_ALLOWED,
        '整体替换内容只能经审批后的提案流程执行',
        { path },
      );
    }
    await resolveVault(vault);
    validateRelativePath(path);
    if (!(await documentExists({ vault, path }))) {
      throw cliError(OBSIDIAN_CLI_ERROR.DOCUMENT_MISSING, `文档不存在：${path}`, { path });
    }
    const before = await readDocument({ vault, path });
    await exec({
      command: 'create', vault, args: { path, content: String(content ?? '') },
      internals: ['overwrite'], allowWrite: true, allowInternal: true,
    });
    const after = await readDocument({ vault, path });
    return {
      path,
      beforeHash: before.contentHash,
      afterHash: after.contentHash,
      expectedHash: sha256(content ?? ''),
    };
  }

  async function wordCount({ vault, path }) {
    await resolveVault(vault);
    const r = await exec({ command: 'wordcount', vault, args: { path: validateRelativePath(path) }, expect: 'text' });
    const words = r.stdout.match(/words?[^\d]*(\d+)/i);
    const characters = r.stdout.match(/characters?[^\d]*(\d+)/i);
    return {
      path,
      words: words ? Number(words[1]) : null,
      characters: characters ? Number(characters[1]) : null,
      raw: r.stdout.trim(),
    };
  }

  return Object.freeze({
    runner: effectiveRunner,
    capabilities: caps,
    vaultCatalog: vaults,
    assertReady,
    getStatus,
    listVaults,
    vaultInfo,
    listFiles,
    readDocument,
    search,
    backlinks,
    outgoingLinks,
    unresolvedLinks,
    orphanDocuments,
    deadendDocuments,
    listTags,
    listProperties,
    outline,
    fileInfo,
    documentExists,
    createDocument,
    appendDocument,
    prependDocument,
    replaceDocumentContent,
    wordCount,
    sha256,
  });
}

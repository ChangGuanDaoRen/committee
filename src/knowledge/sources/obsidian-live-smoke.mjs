// Obsidian 真实 CLI 写入冒烟测试（POC-11）。
//
// 这是**唯一**会对真实 Vault 执行写入的代码路径，且必须由用户显式运行。
// 本模块只做一次「创建 → 重新读取 → 比对 Hash」，不做任何删除/移动/覆盖。
//
// 设计（全部 fail-closed）：
// 1. 缺 confirmWrite 或 acknowledgeTestNoteRemains 一律拒绝（不写任何东西）。
// 2. 目标 Vault 必须由 CLI 唯一解析；未知或歧义都拒绝。
// 3. 只写入显式给出的 Agent Draft 根内（前缀 + 边界匹配）。
// 4. 文件名带时间戳与随机串；写入前先确认不存在，绝不覆盖。
// 5. 写入失败不退化为文件系统写入，也不重试第二次。
// 6. 写入后独立重新读取并计算 SHA-256；不一致即失败。
// 7. 不调用任何删除命令：测试笔记会留在 Vault 里，由用户自行清理。

import crypto from 'node:crypto';
import { validateRelativePath } from '../providers/obsidian-cli/obsidian-cli-command-policy.mjs';
import { isPathUnderRoot } from './source-registry.mjs';

export const LIVE_SMOKE_STATUS = Object.freeze({
  VERIFIED: 'live_write_verified',
  NOT_VERIFIED: 'live_write_not_verified',
  REFUSED: 'live_write_refused',
});

export const LIVE_SMOKE_ERROR = Object.freeze({
  CONFIRMATION_REQUIRED: 'LIVE_SMOKE_CONFIRMATION_REQUIRED',
  ACK_REQUIRED: 'LIVE_SMOKE_ACK_REQUIRED',
  INVALID_FOLDER: 'LIVE_SMOKE_INVALID_FOLDER',
  CLI_NOT_READY: 'LIVE_SMOKE_CLI_NOT_READY',
  VAULT_UNRESOLVED: 'LIVE_SMOKE_VAULT_UNRESOLVED',
  PATH_OUTSIDE_ROOT: 'LIVE_SMOKE_PATH_OUTSIDE_ROOT',
  DOCUMENT_EXISTS: 'LIVE_SMOKE_DOCUMENT_EXISTS',
  WRITE_FAILED: 'LIVE_SMOKE_WRITE_FAILED',
  HASH_MISMATCH: 'LIVE_SMOKE_HASH_MISMATCH',
});

function sha256(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex');
}

/** 规范化 Agent Draft 根：必须是非空、无 ..、无绝对路径的相对目录。 */
export function normalizeDraftRoot(folder) {
  if (typeof folder !== 'string' || folder.trim() === '') {
    return { ok: false, code: LIVE_SMOKE_ERROR.INVALID_FOLDER, message: 'folder 必须是非空字符串' };
  }
  const trimmed = folder.replace(/\/+$/, '');
  try {
    validateRelativePath(`${trimmed}/probe.md`);
  } catch (error) {
    return { ok: false, code: LIVE_SMOKE_ERROR.INVALID_FOLDER, message: error.message };
  }
  return { ok: true, root: `${trimmed}/` };
}

/**
 * 执行一次真实写入冒烟测试。
 *
 * @param {object} input
 * @param {object} input.adapter Obsidian CLI Adapter（真实或合成）
 * @param {string} [input.sourceId] 仅用于记录
 * @param {string} input.vaultName 精确 Vault 名
 * @param {string} [input.folder] Agent Draft 根（默认 98-Agent-Drafts）
 * @param {boolean} [input.confirmWrite]
 * @param {boolean} [input.acknowledgeTestNoteRemains]
 * @param {function} [input.now]
 * @param {string} [input.nonce] 测试注入用
 */
export async function runLiveSmoke({
  adapter, sourceId = null, vaultName, folder = '98-Agent-Drafts',
  confirmWrite = false, acknowledgeTestNoteRemains = false,
  now = () => new Date(), nonce = null,
} = {}) {
  const refuse = (code, message) => ({
    status: LIVE_SMOKE_STATUS.REFUSED, ok: false, code, message,
    wrote: false, deleted: false,
  });

  if (confirmWrite !== true) {
    return refuse(LIVE_SMOKE_ERROR.CONFIRMATION_REQUIRED, '缺少 --confirm-write：拒绝执行真实写入');
  }
  if (acknowledgeTestNoteRemains !== true) {
    return refuse(
      LIVE_SMOKE_ERROR.ACK_REQUIRED,
      '缺少 --acknowledge-test-note-remains：本工具不会删除测试笔记，必须明确确认',
    );
  }
  if (typeof vaultName !== 'string' || vaultName.trim() === '') {
    return refuse(LIVE_SMOKE_ERROR.VAULT_UNRESOLVED, '缺少 --vault');
  }
  const rootResult = normalizeDraftRoot(folder);
  if (!rootResult.ok) return refuse(rootResult.code, rootResult.message);
  const draftRoot = rootResult.root;

  const status = await adapter.getStatus();
  if (status.state !== 'ready') {
    return refuse(
      LIVE_SMOKE_ERROR.CLI_NOT_READY,
      `Obsidian CLI 未就绪：${status.state}`,
    );
  }
  try {
    await adapter.vaultCatalog.resolveVault({ vaultName });
  } catch (error) {
    return refuse(
      LIVE_SMOKE_ERROR.VAULT_UNRESOLVED,
      `Vault 无法唯一解析：${error?.code ?? error?.message}`,
    );
  }

  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const unique = nonce ?? crypto.randomBytes(6).toString('hex');
  const relPath = `${draftRoot}committee-smoke-${stamp}-${unique}.md`;
  validateRelativePath(relPath);
  if (!isPathUnderRoot(relPath, draftRoot)) {
    return refuse(LIVE_SMOKE_ERROR.PATH_OUTSIDE_ROOT, `生成路径不在写入根内：${relPath}`);
  }

  const smokeId = `smoke-${crypto.randomBytes(8).toString('hex')}`;
  const checkLine = `verification=${crypto.randomBytes(16).toString('hex')}`;
  const body = [
    '# Committee CLI 写入冒烟测试', '',
    `- smokeTestId: ${smokeId}`,
    `- createdAt: ${now().toISOString()}`,
    `- sourceId: ${sourceId ?? '(unspecified)'}`,
    '- purpose: 验证 Obsidian 官方 CLI 的创建/读取链路（POC-11）',
    `- ${checkLine}`,
    '',
    '本文件由 Committee 生成，**不会**被工具自动删除。',
    '需要清理时请在 Obsidian 中手动删除。',
    '',
  ].join('\n');

  const exists = await adapter.documentExists({ vault: vaultName, path: relPath });
  if (exists) {
    return refuse(LIVE_SMOKE_ERROR.DOCUMENT_EXISTS, `同名文件已存在，拒绝覆盖：${relPath}`);
  }

  try {
    await adapter.createDocument({ vault: vaultName, path: relPath, content: body });
  } catch (error) {
    return {
      status: LIVE_SMOKE_STATUS.NOT_VERIFIED,
      ok: false,
      code: LIVE_SMOKE_ERROR.WRITE_FAILED,
      message: `CLI 写入失败：${error?.code ?? error?.message}（未退化到文件系统写入）`,
      wrote: false,
      deleted: false,
      path: relPath,
    };
  }

  let readBack;
  try {
    readBack = await adapter.readDocument({ vault: vaultName, path: relPath });
  } catch (error) {
    return {
      status: LIVE_SMOKE_STATUS.NOT_VERIFIED,
      ok: false,
      code: LIVE_SMOKE_ERROR.HASH_MISMATCH,
      message: `写入后无法读回：${error?.code ?? error?.message}`,
      wrote: true,
      deleted: false,
      path: relPath,
    };
  }

  const expected = sha256(body);
  const hashMatch = readBack.contentHash === expected;
  const contentMatch = typeof readBack.content === 'string' && readBack.content.includes(checkLine);

  return {
    status: hashMatch && contentMatch ? LIVE_SMOKE_STATUS.VERIFIED : LIVE_SMOKE_STATUS.NOT_VERIFIED,
    ok: hashMatch && contentMatch,
    code: hashMatch && contentMatch ? null : LIVE_SMOKE_ERROR.HASH_MISMATCH,
    message: hashMatch && contentMatch
      ? '创建 + 读取 + Hash 比对通过（仅代表 CLI 写入链路可用，不代表生产就绪）'
      : '写入后读回的 Hash 或内容不符',
    wrote: true,
    deleted: false,
    path: relPath,
    vaultName,
    sourceId,
    expectedHash: expected,
    actualHash: readBack.contentHash,
    bytes: Buffer.byteLength(body, 'utf8'),
    smokeTestId: smokeId,
  };
}

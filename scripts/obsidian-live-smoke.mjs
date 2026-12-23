#!/usr/bin/env node
// Obsidian 真实 CLI 写入冒烟测试 CLI（POC-11）。
//
// 真正逻辑在 src/knowledge/sources/obsidian-live-smoke.mjs（可单测）；
// 本文件只负责参数解析与输出。
//
// 这是**唯一**会对真实 Vault 执行写入的入口，必须由用户显式运行。
// 默认（缺任何确认参数）直接拒绝，不写入任何东西。

import { createObsidianCliAdapter } from '../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import {
  runLiveSmoke, LIVE_SMOKE_STATUS,
} from '../src/knowledge/sources/obsidian-live-smoke.mjs';

const argv = process.argv.slice(2);
function opt(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
}
function flag(name) { return argv.includes(`--${name}`); }
function line(label, value) { console.log(`  ${String(label).padEnd(30)} ${value}`); }

function printUsage() {
  console.error('');
  console.error('用法：');
  console.error('  npm run obsidian:live-smoke -- \\');
  console.error('    --source <sourceId> \\');
  console.error('    --vault "<精确 Vault 名称>" \\');
  console.error('    --folder "98-Agent-Drafts" \\');
  console.error('    --confirm-write \\');
  console.error('    --acknowledge-test-note-remains');
  console.error('');
  console.error('说明：');
  console.error('  - 只写入指定的 Agent Draft 根，不覆盖已有笔记');
  console.error('  - 写入后重新读取并比对 SHA-256');
  console.error('  - 本工具**没有删除能力**：测试笔记需你自行在 Obsidian 中清理');
  console.error('  - 未提供确认参数时拒绝执行（不写入任何东西）');
  console.error('');
}

async function main() {
  const adapter = createObsidianCliAdapter();
  const result = await runLiveSmoke({
    adapter,
    sourceId: opt('source'),
    vaultName: opt('vault', ''),
    folder: opt('folder', '98-Agent-Drafts'),
    confirmWrite: flag('confirm-write'),
    acknowledgeTestNoteRemains: flag('acknowledge-test-note-remains'),
  });

  if (result.status === LIVE_SMOKE_STATUS.REFUSED) {
    console.error('');
    console.error(`拒绝执行：${result.message}`);
    printUsage();
    process.exitCode = (result.code === 'LIVE_SMOKE_CONFIRMATION_REQUIRED'
      || result.code === 'LIVE_SMOKE_ACK_REQUIRED') ? 2 : 1;
    return;
  }

  console.log('Obsidian 真实 CLI 写入冒烟测试\n');
  line('目标 Vault', opt('vault', '') || '—');
  line('来源 ID', opt('source') ?? '（未提供，仅记录）');
  line('写入路径', result.path);
  line('状态', result.status);
  if (result.expectedHash) line('期望 Hash', `${result.expectedHash.slice(0, 16)}…`);
  if (result.actualHash) line('读回 Hash', `${result.actualHash.slice(0, 16)}…`);
  console.log('');
  console.log(`结论：${result.status}`);
  console.log(`说明：${result.message}`);
  if (result.wrote) {
    console.log(`测试笔记位置：${result.path}`);
    console.log('该文件不会被自动删除，请在 Obsidian 中自行清理。');
  }
  if (result.status !== LIVE_SMOKE_STATUS.VERIFIED) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

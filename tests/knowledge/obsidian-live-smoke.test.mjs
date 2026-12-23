// Obsidian 真实 CLI 写入冒烟测试（POC-11）。
//
// [UNIT]：全部用合成 CLI。真实 Vault 写入**不在自动测试内**——
// 它需要用户显式授权，由 npm run obsidian:live-smoke 单独执行。
//
// 这里要证明的是「安全闸门」本身可靠：
// 缺确认参数时不写、不在 Draft 根外写、不覆盖、写后校验 Hash、永不删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runLiveSmoke, normalizeDraftRoot,
  LIVE_SMOKE_STATUS, LIVE_SMOKE_ERROR,
} from '../../src/knowledge/sources/obsidian-live-smoke.mjs';
import { createObsidianCliAdapter } from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

const FIXED_NOW = () => new Date('2026-01-01T00:00:00.000Z');
const FIXED_STAMP = '2026-01-01T00-00-00-000Z';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

function setup({ files = null, behavior = {} } = {}) {
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: files ?? {
      '欢迎.md': '# 欢迎',
      '98-Agent-Drafts/existing.md': '# 已有草稿',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault], behavior });
  const adapter = createObsidianCliAdapter({ runner: fake.createRunner() });
  return { vault, fake, adapter };
}

const OK_ARGS = {
  confirmWrite: true,
  acknowledgeTestNoteRemains: true,
  vaultName: 'Demo Vault',
  now: FIXED_NOW,
  nonce: 'abc123',
};

// ===========================================================================
// 确认闸门
// ===========================================================================

test('LS1：缺 --confirm-write 时拒绝且不写入', async () => {
  const { adapter, vault } = setup();
  const before = vault.files.size;
  const r = await runLiveSmoke({ ...OK_ARGS, adapter, confirmWrite: false });
  assert.equal(r.status, LIVE_SMOKE_STATUS.REFUSED);
  assert.equal(r.code, LIVE_SMOKE_ERROR.CONFIRMATION_REQUIRED);
  assert.equal(r.wrote, false);
  assert.equal(vault.files.size, before, '拒绝时不得创建任何文件');
});

test('LS2：缺 --acknowledge-test-note-remains 时拒绝', async () => {
  const { adapter, vault } = setup();
  const before = vault.files.size;
  const r = await runLiveSmoke({ ...OK_ARGS, adapter, acknowledgeTestNoteRemains: false });
  assert.equal(r.status, LIVE_SMOKE_STATUS.REFUSED);
  assert.equal(r.code, LIVE_SMOKE_ERROR.ACK_REQUIRED);
  assert.equal(r.wrote, false);
  assert.equal(vault.files.size, before);
});

test('LS3：缺 vault 时拒绝', async () => {
  const { adapter } = setup();
  const r = await runLiveSmoke({ ...OK_ARGS, adapter, vaultName: '' });
  assert.equal(r.status, LIVE_SMOKE_STATUS.REFUSED);
  assert.equal(r.code, LIVE_SMOKE_ERROR.VAULT_UNRESOLVED);
  assert.equal(r.wrote, false);
});

test('LS4：folder 非法（绝对路径 / ..）时拒绝', async () => {
  const { adapter } = setup();
  for (const folder of ['/abs/path', '../outside', 'a/../b', 'C:/Windows']) {
    const r = await runLiveSmoke({ ...OK_ARGS, adapter, folder });
    assert.equal(r.status, LIVE_SMOKE_STATUS.REFUSED, `${folder} 应被拒绝`);
    assert.equal(r.code, LIVE_SMOKE_ERROR.INVALID_FOLDER);
    assert.equal(r.wrote, false);
  }
});

test('LS5：CLI 未就绪时拒绝', async () => {
  const { adapter } = setup({ behavior: { unavailable: true } });
  const r = await runLiveSmoke({ ...OK_ARGS, adapter });
  assert.equal(r.status, LIVE_SMOKE_STATUS.REFUSED);
  assert.equal(r.code, LIVE_SMOKE_ERROR.CLI_NOT_READY);
  assert.equal(r.wrote, false);
});

test('LS6：Vault 不存在时拒绝', async () => {
  const { adapter } = setup();
  const r = await runLiveSmoke({ ...OK_ARGS, adapter, vaultName: 'Nope' });
  assert.equal(r.status, LIVE_SMOKE_STATUS.REFUSED);
  assert.equal(r.code, LIVE_SMOKE_ERROR.VAULT_UNRESOLVED);
  assert.equal(r.wrote, false);
});

// ===========================================================================
// 写入边界
// ===========================================================================

test('LS7：只写 Draft 根内，路径可预测且唯一', async () => {
  const { adapter, vault } = setup();
  const r = await runLiveSmoke({ ...OK_ARGS, adapter });
  assert.equal(r.status, LIVE_SMOKE_STATUS.VERIFIED);
  assert.equal(
    r.path,
    `98-Agent-Drafts/committee-smoke-${FIXED_STAMP}-abc123.md`,
  );
  assert.equal(vault.files.has(r.path), true);
});

test('LS8：同名文件已存在时拒绝覆盖', async () => {
  const target = `98-Agent-Drafts/committee-smoke-${FIXED_STAMP}-abc123.md`;
  const { adapter, vault } = setup({
    files: { [target]: '# 用户已有的同名文件' },
  });
  const r = await runLiveSmoke({ ...OK_ARGS, adapter });
  assert.equal(r.status, LIVE_SMOKE_STATUS.REFUSED);
  assert.equal(r.code, LIVE_SMOKE_ERROR.DOCUMENT_EXISTS);
  assert.equal(r.wrote, false);
  assert.equal(vault.files.get(target), '# 用户已有的同名文件', '原文不得被改动');
});

test('LS9：自定义 Draft 根生效', async () => {
  const { adapter, vault } = setup({
    files: { '06-Logs/Agent-Reports/x.md': 'x' },
  });
  const r = await runLiveSmoke({ ...OK_ARGS, adapter, folder: '06-Logs/Agent-Reports' });
  assert.equal(r.status, LIVE_SMOKE_STATUS.VERIFIED);
  assert.ok(r.path.startsWith('06-Logs/Agent-Reports/'));
  assert.equal(vault.files.has(r.path), true);
});

// ===========================================================================
// 写入与校验
// ===========================================================================

test('LS10：写入后读回的 Hash 与内容校验串一致', async () => {
  const { adapter } = setup();
  const r = await runLiveSmoke({ ...OK_ARGS, adapter });
  assert.equal(r.status, LIVE_SMOKE_STATUS.VERIFIED);
  assert.equal(r.ok, true);
  assert.equal(r.expectedHash, r.actualHash);
  assert.ok(r.smokeTestId.startsWith('smoke-'));
  const content = (await adapter.readDocument({ vault: 'Demo Vault', path: r.path })).content;
  assert.ok(content.includes(r.smokeTestId));
  assert.ok(content.includes('不会'));
});

test('LS11：写入失败时如实标记 not_verified，不退化到 fs', async () => {
  const { adapter, vault } = setup({ behavior: { nonzero: true, nonzeroCommand: 'create' } });
  const before = vault.files.size;
  const r = await runLiveSmoke({ ...OK_ARGS, adapter });
  assert.equal(r.status, LIVE_SMOKE_STATUS.NOT_VERIFIED);
  assert.equal(r.code, LIVE_SMOKE_ERROR.WRITE_FAILED);
  assert.equal(r.wrote, false);
  assert.equal(vault.files.size, before, 'CLI 失败后不得出现任何文件');
});

test('LS12：不同时间戳/随机串产生不同文件名', async () => {
  const { adapter, vault } = setup();
  const r1 = await runLiveSmoke({ ...OK_ARGS, adapter, nonce: 'aaa111' });
  const r2 = await runLiveSmoke({ ...OK_ARGS, adapter, nonce: 'bbb222' });
  assert.notEqual(r1.path, r2.path);
  assert.equal(vault.files.has(r1.path), true);
  assert.equal(vault.files.has(r2.path), true);
});

test('LS13：调用过的 CLI 命令里没有删除/移动/改名', async () => {
  const { adapter, fake } = setup();
  await runLiveSmoke({ ...OK_ARGS, adapter });
  const commands = fake.calledCommands();
  for (const forbidden of ['delete', 'move', 'rename', 'trash', 'eval', 'command']) {
    assert.equal(commands.includes(forbidden), false, `不得调用 ${forbidden}`);
  }
  assert.ok(commands.includes('create'));
  assert.ok(commands.includes('read'));
});

test('LS14：结果显式声明不会删除测试笔记', async () => {
  const { adapter } = setup();
  const r = await runLiveSmoke({ ...OK_ARGS, adapter });
  assert.equal(r.deleted, false);
});

// ===========================================================================
// normalizeDraftRoot
// ===========================================================================

test('LS15：normalizeDraftRoot 规范化与拒绝', () => {
  assert.deepEqual(normalizeDraftRoot('98-Agent-Drafts'), { ok: true, root: '98-Agent-Drafts/' });
  assert.deepEqual(normalizeDraftRoot('98-Agent-Drafts///'), { ok: true, root: '98-Agent-Drafts/' });
  assert.deepEqual(normalizeDraftRoot('a/b/c'), { ok: true, root: 'a/b/c/' });
  for (const bad of ['', '   ', '/abs', '../up', 'a/../b', 'C:/x']) {
    const r = normalizeDraftRoot(bad);
    assert.equal(r.ok, false, `${JSON.stringify(bad)} 应被拒绝`);
    assert.equal(r.code, LIVE_SMOKE_ERROR.INVALID_FOLDER);
  }
});

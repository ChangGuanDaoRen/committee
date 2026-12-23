#!/usr/bin/env node
// Portable Knowledge Profile CLI（POC-11）。
//
// 导出/导入「知识来源与项目配置」（不含 Vault 正文、不含任何凭据或本机路径）。
//
// 用法：
//   node scripts/knowledge-profile.mjs export --output <file>
//   node scripts/knowledge-profile.mjs import --input <file> --dry-run
//   node scripts/knowledge-profile.mjs import --input <file> --apply \
//        --confirm-source <sourceId> [--confirm-source ...] [--allow-write <sourceId>]
//
// 默认（不带 --apply）永远是 dry-run。

import fs from 'node:fs';
import path from 'node:path';
import { createObsidianCliAdapter } from '../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import {
  exportProfile, importProfileDryRun, applyProfile,
} from '../src/knowledge/profile/portable-profile.mjs';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'export';
function opt(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
}
function allOpts(name) {
  const out = [];
  argv.forEach((a, i) => { if (a === `--${name}`) out.push(argv[i + 1]); });
  return out.filter(Boolean);
}
function flag(name) { return argv.includes(`--${name}`); }
function line(label, value) { console.log(`  ${String(label).padEnd(28)} ${value}`); }

const CONFIG_CANDIDATES = [
  path.join(process.cwd(), 'knowledge-sources.local.json'),
  path.join(process.cwd(), 'data', 'knowledge-sources.json'),
];
function loadLocalConfig() {
  if (process.env.COMMITTEE_KNOWLEDGE_SOURCES) {
    return JSON.parse(fs.readFileSync(process.env.COMMITTEE_KNOWLEDGE_SOURCES, 'utf8'));
  }
  for (const c of CONFIG_CANDIDATES) if (fs.existsSync(c)) return JSON.parse(fs.readFileSync(c, 'utf8'));
  return { sources: [], projects: [] };
}

async function main() {
  if (command === 'export') {
    const out = opt('output');
    if (!out) { console.error('必须提供 --output <file>'); process.exitCode = 2; return; }
    const cfg = loadLocalConfig();
    const profile = exportProfile({ sources: cfg.sources ?? [], projects: cfg.projects ?? [] });
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(profile, null, 2)}\n`);
    console.log('知识 Profile 已导出（不含凭据、不含本机路径）\n');
    line('文件', out);
    line('来源数', profile.sources.length);
    line('项目数', profile.projects.length);
    line('profileHash', profile.profileHash.slice(0, 16) + '…');
    return;
  }

  if (command === 'import') {
    const input = opt('input');
    if (!input) { console.error('必须提供 --input <file>'); process.exitCode = 2; return; }
    const profileRaw = fs.readFileSync(input, 'utf8');
    const rawSize = Buffer.byteLength(profileRaw, 'utf8');
    const profile = JSON.parse(profileRaw);

    // 本机重新发现 Vault（不信任任何旧路径）
    const adapter = createObsidianCliAdapter();
    let knownVaults = [];
    try {
      const status = await adapter.getStatus();
      if (status.state === 'ready') {
        knownVaults = (await adapter.listVaults()).map((v) => v.name);
      }
    } catch { /* CLI 不可用：所有 Vault 都会判 blocked */ }

    const { validateProfile } = await import('../src/knowledge/profile/portable-profile.mjs');
    validateProfile(profile, { rawSize });

    const dry = importProfileDryRun({ profile, knownVaults });

    if (!flag('apply')) {
      console.log('知识 Profile 导入 dry-run（不修改任何本机配置）\n');
      line('本机已知 Vault 数', knownVaults.length);
      line('来源数', dry.summary.sourceCount);
      line('可用来源', dry.summary.okSources);
      line('被阻断来源', dry.summary.blockedSources);
      line('需要写权限确认', dry.summary.writeSourcesNeedingConfirmation);
      line('可用项目', dry.summary.projectsOk);
      console.log('');
      for (const s of dry.sources) {
        console.log(`  - ${s.sourceId}: ${s.status} → ${s.proposedAccessMode}${s.issues.length ? ` (${s.issues.join(',')})` : ''}`);
      }
      console.log('');
      console.log('要应用必须显式确认来源：--apply --confirm-source <sourceId> ...');
      return;
    }

    const confirmSources = allOpts('confirm-source');
    const allowWrite = allOpts('allow-write');
    const result = applyProfile({ profile, dryRun: dry, confirmSources, allowWrite });
    const out = opt('output', 'data/knowledge-sources.json');
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });

    // 原子写入 + 保留备份 + 失败回滚（导入失败不得破坏原有配置）
    const backupFile = fs.existsSync(out) ? `${out}.bak-${Date.now()}` : null;
    if (backupFile) fs.copyFileSync(out, backupFile);
    const tmp = `${out}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(result.config, null, 2)}\n`);
      fs.renameSync(tmp, out);
    } catch (error) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      if (backupFile && fs.existsSync(backupFile)) {
        try { fs.copyFileSync(backupFile, out); } catch { /* 尽力回滚 */ }
      }
      throw error;
    }
    if (backupFile) console.log(`旧配置已备份：${backupFile}`);
    console.log('知识 Profile 已应用\n');
    line('写入文件', out);
    line('来源数', result.summary.sourceCount);
    line('其中可写', result.summary.writableSources);
    line('项目数', result.summary.projectCount);
    console.log('');
    console.log('注意：未确认的来源不会写入；写权限必须用 --allow-write 单独授予。');
    return;
  }

  console.error(`未知子命令：${command}`);
  console.error('可用：export | import');
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

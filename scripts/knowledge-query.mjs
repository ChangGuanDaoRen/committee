#!/usr/bin/env node
// 知识来源与知识查询 CLI（POC-10）。
//
// 只读。为了让脚本可用，需要本机配置（不提交 Git）：
//   knowledge-sources.local.json  或  环境变量 COMMITTEE_KNOWLEDGE_SOURCES
//
// 配置形如：
//   {
//     "sources": [
//       { "sourceId": "obsidian-main", "vaultName": "<CLI 中的精确 Vault 名>",
//         "displayName": "主知识库", "accessMode": "read_only",
//         "capabilities": { "read": true, "search": true, "backlinks": true } }
//     ],
//     "projects": [
//       { "projectId": "committee", "displayName": "Committee", "primarySourceId": "obsidian-main" }
//     ]
//   }
//
// 用法：
//   node scripts/knowledge-query.mjs sources [--json]
//   node scripts/knowledge-query.mjs status  --source <sourceId>
//   node scripts/knowledge-query.mjs search  --source <sourceId> --query "关键词" [--limit 20]
//   node scripts/knowledge-query.mjs read    --source <sourceId> --path "Folder/Note.md"
//   node scripts/knowledge-query.mjs list     --source <sourceId> [--folder "03-Projects"]
//   node scripts/knowledge-query.mjs projects

import fs from 'node:fs';
import path from 'node:path';
import { createSourceRegistry } from '../src/knowledge/sources/source-registry.mjs';
import { createKnowledgeSourceService } from '../src/knowledge/sources/knowledge-source-service.mjs';
import { createObsidianCliAdapter } from '../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import { openKnowledgeStore } from '../src/knowledge/knowledge-store.mjs';

const args = process.argv.slice(2);
const command = args[0] ?? 'sources';
const jsonOut = args.includes('--json');
function opt(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}
function line(label, value) { console.log(`  ${String(label).padEnd(24)} ${value}`); }

const CONFIG_CANDIDATES = [
  path.join(process.cwd(), 'knowledge-sources.local.json'),
  path.join(process.cwd(), 'data', 'knowledge-sources.json'),
];

function loadConfig() {
  if (process.env.COMMITTEE_KNOWLEDGE_SOURCES) {
    return JSON.parse(fs.readFileSync(process.env.COMMITTEE_KNOWLEDGE_SOURCES, 'utf8'));
  }
  for (const candidate of CONFIG_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return JSON.parse(fs.readFileSync(candidate, 'utf8'));
    }
  }
  return { sources: [], projects: [] };
}

async function main() {
  const config = loadConfig();
  const registry = createSourceRegistry(config);

  if (command === 'sources') {
    const list = registry.list();
    if (jsonOut) { console.log(JSON.stringify(list, null, 2)); return; }
    console.log('知识来源（本机配置，不含路径）\n');
    if (list.length === 0) {
      console.log('  尚未注册任何来源。');
      console.log('  参考 scripts/knowledge-query.mjs 顶部注释的配置格式。');
      console.log('  本工具不会自动扫描磁盘或自动注册 Vault。');
      return;
    }
    for (const s of list) {
      console.log(`  - ${s.sourceId}  (${s.sourceType}, ${s.accessMode})`);
      line('显示名', s.displayName);
      line('Vault', s.vaultName ?? '—');
      line('能力', `读 ${s.capabilities.read ? 'Y' : 'N'} / 搜 ${s.capabilities.search ? 'Y' : 'N'} / 建 ${s.capabilities.create ? 'Y' : 'N'}`);
      console.log('');
    }
    return;
  }

  if (command === 'projects') {
    const projects = registry.listProjects();
    if (jsonOut) { console.log(JSON.stringify(projects, null, 2)); return; }
    console.log('项目\n');
    if (projects.length === 0) console.log('  （无）');
    for (const p of projects) {
      console.log(`  - ${p.projectId}  ${p.displayName}`);
      if (p.primarySourceId) line('主来源', p.primarySourceId);
    }
    return;
  }

  const sourceId = opt('source');
  if (!sourceId) {
    console.error('必须提供 --source <sourceId>');
    process.exitCode = 2;
    return;
  }

  // 知识库只用于提案持久化；查询不需要写入，使用临时目录避免污染。
  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'temp', 'kq-'));
  const store = openKnowledgeStore({ file: path.join(tmpDir, 'knowledge.db') });
  const adapter = createObsidianCliAdapter();
  const service = createKnowledgeSourceService({
    sourceRegistry: registry, adapter, knowledgeStore: store,
  });

  try {
    if (command === 'status') {
      const status = await service.getSourceStatus(sourceId);
      if (jsonOut) { console.log(JSON.stringify(status, null, 2)); return; }
      console.log(`来源状态：${sourceId}\n`);
      line('Vault 可解析', status.vault?.resolved ? 'YES' : 'NO');
      line('CLI 状态', status.cli?.state ?? '—');
      line('CLI 版本', status.cli?.cliVersion ?? '—');
      line('访问模式', status.accessMode);
      return;
    }

    if (command === 'search') {
      const query = opt('query');
      if (!query) { console.error('必须提供 --query'); process.exitCode = 2; return; }
      const r = await service.searchDocuments({
        sourceId, query, limit: Number(opt('limit', '20')),
      });
      if (jsonOut) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(`搜索：${query}（来源 ${sourceId}）\n`);
      if (r.empty) { console.log('  没有匹配。'); return; }
      for (const item of r.results) console.log(`  - ${item.path}`);
      console.log(`\n  仅显示有权限的文档；总数不对外泄漏。`);
      return;
    }

    if (command === 'read') {
      const rel = opt('path');
      if (!rel) { console.error('必须提供 --path'); process.exitCode = 2; return; }
      const doc = await service.getDocument({ sourceId, path: rel });
      if (jsonOut) { console.log(JSON.stringify(doc, null, 2)); return; }
      console.log(`文档：${doc.path}`);
      line('标题', doc.title);
      line('内容 Hash', doc.contentHash.slice(0, 16) + '…');
      line('字节数', doc.bytes);
      line('属性', doc.properties.map((p) => p.name).join(', ') || '（无）');
      console.log('\n' + '-'.repeat(60));
      console.log(doc.content);
      console.log('-'.repeat(60));
      return;
    }

    if (command === 'list') {
      const docs = await service.listDocuments({
        sourceId, folder: opt('folder'), ext: opt('ext', 'md'),
      });
      if (jsonOut) { console.log(JSON.stringify(docs, null, 2)); return; }
      console.log(`文档列表（来源 ${sourceId}，共 ${docs.length}）\n`);
      for (const d of docs.slice(0, 200)) console.log(`  - ${d.path}`);
      if (docs.length > 200) console.log(`  … 还有 ${docs.length - 200} 条`);
      return;
    }

    console.error(`未知子命令：${command}`);
    console.error('可用：sources | status | search | read | list | projects');
    process.exitCode = 2;
  } finally {
    try { store.close(); } catch { /* 已关 */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

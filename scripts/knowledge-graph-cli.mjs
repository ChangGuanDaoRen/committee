#!/usr/bin/env node
// Knowledge Graph 查询 CLI（POC-11）。
//
// 只读：需要本机配置（data/knowledge-sources.json 或 COMMITTEE_KNOWLEDGE_SOURCES）。
// 输出不含正文；不修改任何 Vault。
//
// 用法：
//   node scripts/knowledge-graph-cli.mjs overview
//   node scripts/knowledge-graph-cli.mjs project --project <projectId>
//   node scripts/knowledge-graph-cli.mjs orphans
//   node scripts/knowledge-graph-cli.mjs unresolved

import fs from 'node:fs';
import path from 'node:path';
import { createObsidianCliAdapter } from '../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import { createObsidianRequestScheduler } from '../src/knowledge/cli/obsidian-request-scheduler.mjs';
import { createScheduledAdapter } from '../src/knowledge/cli/scheduled-adapter.mjs';
import { createKnowledgeSourceService } from '../src/knowledge/sources/knowledge-source-service.mjs';
import { createSourceRegistry } from '../src/knowledge/sources/source-registry.mjs';
import { buildKnowledgeGraph } from '../src/knowledge/graph/knowledge-graph.mjs';
import { openKnowledgeStore } from '../src/knowledge/knowledge-store.mjs';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'overview';
function opt(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
}
const jsonOut = argv.includes('--json');
function line(label, value) { console.log(`  ${String(label).padEnd(26)} ${value}`); }

const CONFIG_CANDIDATES = [
  path.join(process.cwd(), 'knowledge-sources.local.json'),
  path.join(process.cwd(), 'data', 'knowledge-sources.json'),
];
function loadConfig() {
  if (process.env.COMMITTEE_KNOWLEDGE_SOURCES) {
    return JSON.parse(fs.readFileSync(process.env.COMMITTEE_KNOWLEDGE_SOURCES, 'utf8'));
  }
  for (const c of CONFIG_CANDIDATES) if (fs.existsSync(c)) return JSON.parse(fs.readFileSync(c, 'utf8'));
  return { sources: [], projects: [] };
}

async function main() {
  const cfg = loadConfig();
  const registry = createSourceRegistry(cfg);
  if (registry.list().length === 0) {
    console.log('尚未注册任何知识来源（见 docs/operations/poc-10-operations-runbook.md）。');
    console.log('本命令不会自动发现或注册 Vault。');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'temp', 'graph-'));
  const store = openKnowledgeStore({ file: path.join(tmpDir, 'knowledge.db') });
  const scheduler = createObsidianRequestScheduler();
  const adapter = createScheduledAdapter(createObsidianCliAdapter(), scheduler);
  const service = createKnowledgeSourceService({ sourceRegistry: registry, adapter, knowledgeStore: store });

  try {
    const sources = [];
    const projects = {};
    const truncatedSources = [];
    const failedSources = [];
    let failedDocuments = 0;
    for (const p of registry.listProjects()) {
      projects[p.projectId] = {
        projectId: p.projectId,
        sourceIds: [p.primarySourceId, ...p.relatedSourceIds].filter(Boolean),
        documentPatterns: p.documentPatterns ?? [],
      };
    }
    for (const src of registry.list()) {
      if (src.sourceType !== 'obsidian_vault') continue;
      const entry = { sourceId: src.sourceId, documents: [], links: [] };
      try {
        const docs = await service.listDocuments({ sourceId: src.sourceId });
        // 超过上限即截断：必须标 partial，不能把截断结果当作完整图谱
        if (docs.length > 200) truncatedSources.push(src.sourceId);
        for (const d of docs.slice(0, 200)) {
          try {
            const meta = await service.getDocumentGraphMeta({ sourceId: src.sourceId, path: d.path });
            entry.documents.push({ path: meta.path, title: meta.title, tags: meta.tags, aliases: meta.aliases, contentHash: meta.contentHash });
            const links = await service.getOutgoingLinks({ sourceId: src.sourceId, path: d.path });
            entry.links.push({ from: d.path, targets: links.results });
          } catch { failedDocuments += 1; /* 单个文档失败跳过，但计入 partial */ }
        }
      } catch (e) {
        failedSources.push(src.sourceId);
        console.error(`跳过来源 ${src.sourceId}: ${e.code ?? e.message}`);
      }
      sources.push(entry);
    }

    const complete = truncatedSources.length === 0 && failedSources.length === 0 && failedDocuments === 0;
    const graph = buildKnowledgeGraph({
      sources, projects,
      completeness: { complete, truncatedSources, failedSources, failedDocuments },
    });

    if (command === 'overview') {
      const o = graph.overview();
      if (jsonOut) { console.log(JSON.stringify(o, null, 2)); return; }
      console.log('Knowledge Graph 概览\n');
      for (const [k, v] of Object.entries(o)) {
        line(k, (v && typeof v === 'object') ? JSON.stringify(v) : String(v));
      }
      return;
    }
    if (command === 'project') {
      const r = graph.byProject(opt('project', ''));
      if (jsonOut) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(`项目子图：${opt('project', '')}（节点 ${r.nodes.length}，边 ${r.edges.length}）\n`);
      for (const n of r.nodes) console.log(`  - ${n.sourceId}::${n.relativePath}`);
      return;
    }
    if (command === 'orphans') {
      const r = graph.orphans();
      if (jsonOut) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(`孤立节点（${r.length}）\n`);
      for (const n of r) console.log(`  - ${n.sourceId}::${n.relativePath}`);
      return;
    }
    if (command === 'unresolved') {
      const r = graph.unresolved();
      if (jsonOut) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(`未解析链接（${r.length}）\n`);
      for (const e of r) console.log(`  - ${e.sourceNodeId} → ${e.targetName}`);
      return;
    }
    console.error(`未知子命令：${command}`);
    console.error('可用：overview | project --project <id> | orphans | unresolved');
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

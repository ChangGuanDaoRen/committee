// Legacy 迁移盘点测试（POC-06）。
//
// 全部使用合成目录。**不扫描真实 C:\central 或 C:\tools\my-agent。**
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inventorySource, EXCLUDED_DIRS, EXCLUDED_FILE_PATTERNS } from '../../src/migration/filesystem-inventory.mjs';
import { classifyCentralEntry, suggestKnowledgeKindForCentral } from '../../src/migration/central-classifier.mjs';
import { mapMyAgentEntry, listAssetMap } from '../../src/migration/my-agent-asset-mapper.mjs';
import { buildMigrationPlan, executeImport } from '../../src/migration/migration-plan.mjs';
import { buildSummaryReport, buildNotScannedReport, writeDetailedReport } from '../../src/migration/migration-report.mjs';
import { resolveSource, listSources, LEGACY_SOURCES } from '../../src/migration/legacy-source-catalog.mjs';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

function writeFile(root, rel, content = 'x') {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

// ---- Source Catalog ----

test('MG1：只允许两个固定别名', () => {
  assert.deepEqual(Object.keys(LEGACY_SOURCES).sort(), ['central', 'my-agent']);
  assert.throws(() => resolveSource('etc'), (e) => e.code === 'MIGRATION_SOURCE_UNKNOWN');
  assert.throws(() => resolveSource('/etc/passwd'), (e) => e.code === 'MIGRATION_SOURCE_UNKNOWN');
});

test('MG2：listSources 不暴露完整绝对路径', () => {
  const list = listSources();
  assert.equal(list.length, 2);
  for (const s of list) {
    assert.ok(s.alias);
    assert.ok('pathHint' in s);
    // 不应有原始 Windows 绝对路径字段
    assert.equal('path' in s, false);
  }
});

// ---- Scanner ----

test('MG3：metadata-only 不读内容', (t) => {
  const root = tmp(t, 'committee-mg3-');
  writeFile(root, 'a.md', 'SECRET CONTENT');
  const r = inventorySource({ rootPath: root });
  assert.equal(r.stats.mode, 'metadata-only');
  assert.equal(r.stats.contentRead, false);
  assert.equal(r.entries.length, 1);
  // 条目里没有 content 字段
  assert.equal('content' in r.entries[0], false);
});

test('MG4：排除 .git / node_modules / 数据库 / .env / 私钥', (t) => {
  const root = tmp(t, 'committee-mg4-');
  writeFile(root, 'keep.md');
  writeFile(root, '.git/config');
  writeFile(root, 'node_modules/pkg/index.js');
  writeFile(root, 'data.db');
  writeFile(root, '.env');
  writeFile(root, 'id_rsa');
  writeFile(root, 'server.key');
  writeFile(root, 'cert.pem');
  writeFile(root, 'token.txt');
  writeFile(root, 'app.log');

  const r = inventorySource({ rootPath: root });
  const kept = r.entries.map((e) => e.relPath);
  assert.deepEqual(kept, ['keep.md']);
  const reasons = new Set(r.excluded.map((e) => e.reason));
  assert.ok(reasons.has('excluded_dir'));
  assert.ok(reasons.has('excluded_file'));
});

test('MG5：不修改源目录（只读）', (t) => {
  const root = tmp(t, 'committee-mg5-');
  writeFile(root, 'a.md', 'original');
  const before = fs.readFileSync(path.join(root, 'a.md'), 'utf8');
  const beforeMtime = fs.statSync(path.join(root, 'a.md')).mtimeMs;
  inventorySource({ rootPath: root });
  assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), before);
  assert.equal(fs.statSync(path.join(root, 'a.md')).mtimeMs, beforeMtime);
  // 源目录里没有新增文件
  assert.deepEqual(fs.readdirSync(root).sort(), ['a.md']);
});

test('MG6：不跟随符号链接', (t) => {
  const root = tmp(t, 'committee-mg6-');
  const outside = tmp(t, 'committee-mg6-outside-');
  writeFile(outside, 'secret.md', 'outside');
  writeFile(root, 'inside.md');
  try {
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
  } catch {
    // Windows 无权限创建链接时跳过该断言
    return;
  }
  const r = inventorySource({ rootPath: root });
  const kept = r.entries.map((e) => e.relPath);
  assert.ok(!kept.some((p) => p.includes('secret.md')), '不得跟随链接读到外部文件');
  assert.ok(r.excluded.some((e) => e.reason === 'symlink_or_reparse'));
});

test('MG7：深度上限生效', (t) => {
  const root = tmp(t, 'committee-mg7-');
  // 建 6 层
  writeFile(root, 'a/b/c/d/e/f/deep.md');
  const r = inventorySource({ rootPath: root, limits: { maxDepth: 2 } });
  assert.ok(r.excluded.some((e) => e.reason === 'max_depth'));
});

test('MG8：文件数上限生效', (t) => {
  const root = tmp(t, 'committee-mg8-');
  for (let i = 0; i < 10; i += 1) writeFile(root, `f${i}.md`);
  const r = inventorySource({ rootPath: root, limits: { maxFiles: 3 } });
  assert.equal(r.entries.length, 3);
  assert.equal(r.truncated, true);
});

test('MG9：总大小上限生效', (t) => {
  const root = tmp(t, 'committee-mg9-');
  writeFile(root, 'big.md', 'x'.repeat(1000));
  const r = inventorySource({ rootPath: root, limits: { maxTotalBytes: 100 } });
  assert.equal(r.entries.length, 0);
  assert.equal(r.truncated, true);
});

test('MG10：不存在的路径抛稳定错误', () => {
  assert.throws(() => inventorySource({ rootPath: path.join(os.tmpdir(), 'definitely-not-here-xyz') }),
    (e) => e.code === 'MIGRATION_SOURCE_NOT_FOUND');
});

test('MG11：文件路径（非目录）被拒绝', (t) => {
  const root = tmp(t, 'committee-mg11-');
  const f = writeFile(root, 'a.md');
  assert.throws(() => inventorySource({ rootPath: f }),
    (e) => e.code === 'MIGRATION_SOURCE_NOT_DIRECTORY');
});

// ---- Classifier ----

test('MG12：central 分类建议全部需要人工确认', () => {
  const cases = [
    { relPath: 'notes/a.md', ext: '.md' },
    { relPath: 'decisions/b.md', ext: '.md' },
    { relPath: 'temp/c.bak', ext: '.bak' },
    { relPath: 'bin/d.mjs', ext: '.mjs' },
    { relPath: 'unknown.zzz', ext: '.zzz' },
  ];
  for (const c of cases) {
    const r = classifyCentralEntry(c);
    assert.equal(r.requiresHumanReview, true, `${c.relPath} 必须要求人工确认`);
    assert.ok(r.category);
    assert.ok(['high', 'medium', 'low'].includes(r.confidence));
  }
});

test('MG13：历史决策只建议为个人知识，不自动变正式决议', () => {
  const r = classifyCentralEntry({ relPath: 'decisions/20260101-x.md', ext: '.md' });
  assert.equal(r.category, 'historical_decision');
  const s = suggestKnowledgeKindForCentral(r.category);
  assert.equal(s.kind, 'personal_private', '历史决策不得自动映射为 official_archive');
  assert.notEqual(s.kind, 'official_archive');
  assert.equal(s.classification, 'confidential');
});

test('MG14：源码与临时文件不建议进知识库', () => {
  assert.equal(suggestKnowledgeKindForCentral('source_code').kind, null);
  assert.equal(suggestKnowledgeKindForCentral('temporary_file').kind, null);
});

// ---- my-agent Mapper ----

test('MG15：my-agent 资产映射表完整', () => {
  const map = listAssetMap();
  assert.ok(map.length >= 9);
  const assets = map.map((m) => m.asset);
  for (const expected of ['Agent Profiles', 'Agent Runtime', 'Tools', 'MCP Config',
    'Model Config', 'Run History', 'Knowledge / Memory', 'Permissions', 'Session Data']) {
    assert.ok(assets.includes(expected), `缺少资产映射：${expected}`);
  }
  // Session Data 必须排除
  const session = map.find((m) => m.asset === 'Session Data');
  assert.equal(session.status, 'exclude');
});

test('MG16：my-agent 路径映射不产生正式事实', () => {
  const cases = [
    'members/abc/member.json',
    'runs/2026/x.json',
    'sessions/s1/turn.json',
    'memory/m1.md',
    'kernel/agent.mjs',
  ];
  for (const relPath of cases) {
    const m = mapMyAgentEntry({ relPath });
    assert.ok(m.asset, `${relPath} 应能映射到某资产`);
    assert.ok(['map_only', 'keep_external', 'exclude', 'evaluate'].includes(m.status));
  }
});

// ---- Plan ----

test('MG17：计划不执行导入', (t) => {
  const root = tmp(t, 'committee-mg17-');
  writeFile(root, 'notes/a.md');
  const inv = inventorySource({ rootPath: root });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory: inv });
  assert.equal(plan.executed, false);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.importExecutorAvailable, false);
});

test('MG18：计划条目不产生正式组织事实', (t) => {
  const root = tmp(t, 'committee-mg18-');
  writeFile(root, 'notes/a.md');
  writeFile(root, 'decisions/b.md');
  const inv = inventorySource({ rootPath: root });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory: inv });
  for (const e of plan.entries) {
    assert.equal(e.producesOfficialFact, false, '任何计划条目都不得声明会产生正式组织事实');
  }
});

test('MG19：执行导入永远被拒绝', () => {
  assert.throws(() => executeImport(), (e) => e.code === 'MIGRATION_IMPORT_NOT_IMPLEMENTED');
});

test('MG20：未知来源别名被拒', (t) => {
  const root = tmp(t, 'committee-mg20-');
  writeFile(root, 'a.md');
  const inv = inventorySource({ rootPath: root });
  assert.throws(() => buildMigrationPlan({ sourceAlias: 'evil', inventory: inv }),
    (e) => e.code === 'MIGRATION_SOURCE_UNKNOWN');
});

// ---- Report ----

test('MG21：未扫描时报告明确显示 NOT SCANNED', () => {
  const r = buildNotScannedReport({ sourceAlias: 'central' });
  assert.equal(r.scanned, false);
  assert.equal(r.status, 'NOT SCANNED');
  assert.equal(r.stats, null);
});

test('MG22：摘要报告不含逐条路径', (t) => {
  const root = tmp(t, 'committee-mg22-');
  writeFile(root, 'notes/secret-name.md');
  const inv = inventorySource({ rootPath: root });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory: inv });
  const report = buildSummaryReport({ sourceAlias: 'central', inventory: inv, plan });
  const text = JSON.stringify(report);
  assert.equal(text.includes('secret-name.md'), false, '摘要不得包含具体文件名');
  assert.equal(report.scanned, true);
  assert.equal(report.contentRead, false);
});

test('MG23：详细报告写入临时目录且带 Hash', (t) => {
  const root = tmp(t, 'committee-mg23-');
  writeFile(root, 'notes/a.md');
  const inv = inventorySource({ rootPath: root });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory: inv });
  const detailed = writeDetailedReport({ sourceAlias: 'central', inventory: inv, plan });
  t.after(() => { try { fs.rmSync(detailed.dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  assert.ok(fs.existsSync(detailed.file));
  assert.match(detailed.sha256, /^[0-9a-f]{64}$/);
  // 必须落在系统临时目录
  assert.ok(detailed.dir.startsWith(os.tmpdir()));
});

test('MG24：my-agent 计划不产生知识项建议', (t) => {
  const root = tmp(t, 'committee-mg24-');
  writeFile(root, 'members/abc/member.json');
  const inv = inventorySource({ rootPath: root });
  const plan = buildMigrationPlan({ sourceAlias: 'my-agent', inventory: inv });
  for (const e of plan.entries) {
    assert.equal(e.proposedKnowledgeKind, null, 'my-agent 资产不应直接建议为知识项');
  }
});

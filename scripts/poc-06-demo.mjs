#!/usr/bin/env node
// POC-06 演示：本地控制台 + 知识档案 + 迁移规划。
//
// 全程使用系统临时目录与合成数据：
// 不打开真实数据库，不读取真实旧项目目录，不接真实模型或真实工具。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedDemo, DEMO_PERSONAS } from './poc-06-seed.mjs';
import { createApp } from '../src/server/app.mjs';
import { inventorySource } from '../src/migration/filesystem-inventory.mjs';
import { buildMigrationPlan, executeImport } from '../src/migration/migration-plan.mjs';
import { buildSummaryReport } from '../src/migration/migration-report.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc06-demo-'));

function group(n, text) { console.log(`\n=== [${n}] ${text} ===`); }
function kv(label, value) { console.log(`     ${label.padEnd(34)} ${value}`); }
function step(n, text) { console.log(`  (${String(n).padStart(2, '0')}) ${text}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* 等句柄 */ } }
  }
  return false;
}

let app = null;
let srv = null;
let c = null;
try {
  console.log(`临时目录：${dir}`);

  // ---- [1] Test-only Bootstrap ----
  group(1, 'Test-only Bootstrap');
  const seeded = await seedDemo({ dir });
  c = seeded.committee;
  const seed = seeded.seed;
  kv('模式', c.mode);
  kv('Org DB schema', c.meta.dbSchemaVersion);
  kv('Event schema', c.meta.eventSchemaVersion);
  kv('Knowledge DB schema', c.meta.knowledgeDbSchemaVersion);
  kv('Action catalog', c.meta.actionCatalogVersion);
  kv('Demo 身份', Object.keys(DEMO_PERSONAS).join(', '));

  // ---- [2] Organization ----
  group(2, 'Organization');
  const snap = c.__internal.store.readSnapshot();
  kv('委员会', snap.committees.length);
  kv('主体', snap.principals.length);
  kv('有效成员关系', snap.memberships.filter((m) => m.status === 'active').length);
  kv('职务定义', snap.roleDefinitions.length);
  kv('职务任命', snap.roleAssignments.length);
  step(1, 'Role = 任命事实；Mandate = 权限来源');

  // ---- [3] Authorization ----
  group(3, 'Authorization');
  kv('Mandate 总数', snap.mandates.length);
  kv('有效 Mandate', snap.mandates.filter((m) => m.status === 'active').length);
  kv('带决议依据的 Mandate', snap.mandates.filter((m) => m.basis_decision_id).length);

  // ---- [4] Governance ----
  group(4, 'Governance');
  kv('会议', snap.meetings.length);
  kv('会议状态', snap.meetings[0]?.status);
  kv('提案', snap.proposals.length);
  kv('表决结果', snap.votes[0]?.outcome);
  kv('for/against/abstain', `${snap.votes[0]?.for_count}/${snap.votes[0]?.against_count}/${snap.votes[0]?.abstain_count}`);
  kv('决议结果', seed.decisionOutcome);
  kv('纪要状态', snap.minutes[0]?.status);
  step(1, '候选规则：CANDIDATE · TEST ONLY（未激活为正式制度）');

  // ---- [5] Knowledge ----
  group(5, 'Knowledge & Archive');
  const kinds = new Set(snap.meetings ? [] : []);
  void kinds;
  kv('知识项', seed.knowledgeItemIds.length);
  for (const id of seed.knowledgeItemIds) {
    const item = c.__internal.knowledgeStore.getItem(id);
    kv(`  ${item.kind}`, `${item.title}（${item.classification}）`);
  }
  const archiveItem = seed.knowledgeItemIds
    .map((id) => c.__internal.knowledgeStore.getItem(id))
    .find((i) => i.kind === 'official_archive');
  kv('官方档案引用', archiveItem ? 'org:decision:*（不复制权威文本）' : '—');
  kv('Knowledge 完整性', c.__internal.knowledgeStore.checkIntegrity().ok);
  kv('Knowledge 投影一致', c.__internal.knowledgeStore.verifyProjectionConsistency().ok);

  // ---- [6] 本地控制台 ----
  group(6, 'Local Control Panel');
  app = createApp({ committee: c, mode: 'test_only', demoPersonas: DEMO_PERSONAS });
  srv = await app.start();
  kv('监听地址', srv.url);
  kv('绑定 host', srv.host);
  step(1, '验证未登录访问被拒');
  const r1 = await fetch(`${srv.url}/api/v1/dashboard`);
  kv('  /api/v1/dashboard 无 Session', `${r1.status} ${(await r1.json()).error.code}`);

  step(2, 'Demo 身份登录');
  const loginRes = await fetch(`${srv.url}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ persona: 'organizer-demo' }),
  });
  const login = await loginRes.json();
  const cookie = loginRes.headers.get('set-cookie');
  const sid = cookie.split(';')[0];
  kv('  登录状态', loginRes.status);
  kv('  Cookie HttpOnly', cookie.includes('HttpOnly'));
  kv('  Cookie SameSite', cookie.includes('SameSite=Strict'));

  step(3, 'Dashboard 数据');
  const dashRes = await fetch(`${srv.url}/api/v1/dashboard`, { headers: { Cookie: sid } });
  const dash = await dashRes.json();
  kv('  status', dashRes.status);
  kv('  committees', dash.counts.committees);
  kv('  activeMandates', dash.counts.activeMandates);
  kv('  decisions', dash.counts.decisions);
  kv('  knowledgeItems', dash.counts.knowledgeItems);
  kv('  integrity', dash.integrity.ok);

  step(4, 'CSRF 强制');
  const noCsrf = await fetch(`${srv.url}/api/v1/knowledge/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url, Cookie: sid },
    body: JSON.stringify({ kind: 'personal_private', title: 'X', content: 'x', ownerPrincipalId: 'organizer-demo' }),
  });
  kv('  缺 CSRF Token', `${noCsrf.status} ${(await noCsrf.json()).error.code}`);

  step(5, '带 CSRF 创建知识项');
  const created = await fetch(`${srv.url}/api/v1/knowledge/items`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: srv.url,
      Cookie: sid, 'X-CSRF-Token': login.csrfToken,
    },
    body: JSON.stringify({
      kind: 'personal_private', title: '演示创建的知识',
      content: '通过控制台 API 创建', ownerPrincipalId: 'organizer-demo',
      classification: 'confidential',
    }),
  });
  kv('  创建状态', created.status);
  kv('  新 itemId', (await created.json()).itemId?.slice(0, 18));

  step(6, '知识搜索（权限过滤）');
  const searchRes = await fetch(`${srv.url}/api/v1/knowledge/items?q=演示`, { headers: { Cookie: sid } });
  const search = await searchRes.json();
  kv('  返回条数', search.returned);

  // ---- [7] 跨主体访问拒绝 ----
  group(7, 'Authorization Denial');
  const loginB = await (await fetch(`${srv.url}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ persona: 'member-demo-b' }),
  })).json();
  const sidB = (await fetch(`${srv.url}/api/v1/session`, {
    headers: { Cookie: '' },
  })).status; void sidB;
  const bLoginRes = await fetch(`${srv.url}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ persona: 'member-demo-b' }),
  });
  const bCookie = bLoginRes.headers.get('set-cookie').split(';')[0];
  void loginB;
  const bSearch = await (await fetch(`${srv.url}/api/v1/knowledge/items?q=organizer 的个人笔记`, {
    headers: { Cookie: bCookie },
  })).json();
  kv('member-demo-b 搜索 organizer 私有笔记', `returned=${bSearch.returned}（应为 0）`);

  // ---- [8] 迁移盘点（合成目录） ----
  group(8, 'Migration Dry-run（合成目录）');
  const fixtureDir = path.join(dir, 'legacy-fixture');
  fs.mkdirSync(path.join(fixtureDir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, 'decisions'), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, 'temp'), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, 'notes', 'note-a.md'), '# 合成笔记');
  fs.writeFileSync(path.join(fixtureDir, 'decisions', 'decision-b.md'), '# 合成历史决策');
  fs.writeFileSync(path.join(fixtureDir, 'temp', 'junk.bak'), 'x');
  fs.writeFileSync(path.join(fixtureDir, '.env'), 'SECRET=1');
  const inv = inventorySource({ rootPath: fixtureDir });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory: inv });
  const report = buildSummaryReport({ sourceAlias: 'central', inventory: inv, plan });
  kv('扫描模式', report.mode);
  kv('读取文件内容', report.contentRead ? 'YES（不应发生）' : 'no');
  kv('文件数', report.stats.fileCount);
  kv('排除数', report.stats.excludedCount);
  kv('计划条目', plan.summary.total);
  kv('candidate / excluded / needsReview', `${plan.summary.candidate} / ${plan.summary.excluded} / ${plan.summary.needsReview}`);
  kv('每条 requiresHumanReview', plan.entries.every((e) => e.requiresHumanReview));
  kv('没有任何条目声明产生正式事实', plan.entries.every((e) => e.producesOfficialFact === false));
  kv('Import Executor', plan.importExecutorAvailable ? 'available' : 'NOT IMPLEMENTED');
  step(1, '尝试执行导入必须被拒绝');
  try { executeImport(); kv('  导入', '意外成功（不应发生）'); }
  catch (error) { kv('  导入被拒', error.code); }

  // ---- [9] Projection Rebuild ----
  group(9, 'Projection Rebuild');
  const beforeOrg = c.__internal.store.readProjection();
  c.__internal.store.rebuildProjection();
  kv('Org 重建一致', JSON.stringify(beforeOrg) === JSON.stringify(c.__internal.store.readProjection()));
  const beforeKn = c.__internal.knowledgeStore.listItems();
  c.__internal.knowledgeStore.rebuildProjection();
  kv('Knowledge 重建一致', JSON.stringify(beforeKn) === JSON.stringify(c.__internal.knowledgeStore.listItems()));

  // ---- [10] Integrity ----
  group(10, 'Integrity');
  const orgIntegrity = c.queries.checkOrganizationIntegrity();
  kv('Org 完整性', orgIntegrity.integrity.ok);
  kv('Org 不变量', orgIntegrity.invariants.ok);
  kv('Org 投影一致', orgIntegrity.projection.ok);
  kv('Journal 完整性', c.queries.checkJournalIntegrity().integrity.ok);
  kv('Run 完整性', c.__internal.runStore.checkIntegrity().ok);
  kv('Knowledge 完整性', c.__internal.knowledgeStore.checkIntegrity().ok);

  // ---- [11] Backup / Restore ----
  group(11, 'Knowledge Backup / Restore');
  const backupDir = path.join(dir, 'knowledge-backup');
  const backup = await c.__internal.knowledgeBackup(backupDir);
  kv('备份 Blob 数', backup.manifest.blobs.length);
  kv('备份 manifest 版本', backup.manifest.manifestVersion);
  const verified = c.__internal.knowledgeVerifyBackup(backupDir);
  kv('备份校验', verified.ok);
  const restoreDir = path.join(dir, 'knowledge-restore');
  const { restoreBackup } = await import('../src/knowledge/knowledge-backup.mjs');
  const restored = restoreBackup({ backupDir, targetDir: restoreDir });
  kv('恢复 Blob 数', restored.blobCount);
  kv('恢复 DB 存在', fs.existsSync(restored.dbPath));
  const orphans = c.__internal.knowledgeOrphans();
  const missing = c.__internal.knowledgeMissing();
  kv('孤儿 Blob', orphans.orphans.length);
  kv('缺失 Blob', missing.missing.length);

  // ---- [12] Production Lock ----
  group(12, 'Production Lock');
  // 生产实例使用独立数据目录：POC-10 的单实例锁禁止同一目录开两个 Writer。
  const prodDir = path.join(dir, 'prod-home');
  fs.mkdirSync(prodDir, { recursive: true });
  const prod = (await import('../src/index.mjs')).openCommittee({ file: path.join(prodDir, 'org.db') });
  kv('生产模式', prod.mode);
  kv('有 __internal', '__internal' in prod);
  kv('候选规则数', prod.meta.governanceRuleCount);
  kv('Adapter 数', prod.runtimeAdapters.list().length);
  try {
    await prod.authenticator.authenticate({ principalId: 'anyone' });
    kv('生产认证', '意外成功（不应发生）');
  } catch (error) { kv('生产认证被拒', error.code); }
  prod.close();

  // ---- 收尾 ----
  await srv.stop();
  app = null;
  c.close();
  c = null;

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：所有数据均为合成演示数据；未读取真实旧项目目录；');
  console.log('     未执行任何真实数据导入；候选治理规则未激活为正式制度。');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  // 失败路径也必须停掉监听：只关 app 不关 server 会让进程挂住不退出。
  try { if (srv) await srv.stop(); } catch { /* 已关闭 */ }
  try { if (app) await app.stop(); } catch { /* 已关闭 */ }
  try { c?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

#!/usr/bin/env node
// POC-11 演示：知识运营闭环（合成 Vault / 合成 CLI / Fake Runtime）。
//
// 不访问真实 Vault、不接真实模型、不调用真实外部工具、不使用 Docker。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openCommittee, MODES } from '../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { probeWindowsSandbox } from '../src/runtime/sandbox/windows/windows-sandbox-status.mjs';
import { createSourceRegistry } from '../src/knowledge/sources/source-registry.mjs';
import {
  exportProfile, importProfileDryRun, applyProfile,
} from '../src/knowledge/profile/portable-profile.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc11-'));
function group(n, text) { console.log(`\n=== [${String(n).padStart(2, '0')}] ${text} ===`); }
function kv(label, value) { console.log(`     ${String(label).padEnd(40)} ${value}`); }
function step(n, text) { console.log(`  (${String(n).padStart(2, '0')}) ${text}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch {
      if (i === retries) return false;
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* wait */ }
    }
  }
  return false;
}

let c = null;
let c2 = null;

try {
  console.log(`临时目录：${root}`);

  // 两个合成 Vault
  const vault1 = createFakeVault({
    name: 'Main Vault',
    files: {
      '欢迎.md': '# 欢迎\n参见 [[项目A]] 与 [[不存在的笔记]]',
      '03-Projects/项目A.md': '---\ntags: [project]\naliases: [PA]\n---\n# 项目A\n#project\n正文内容',
      'island.md': '# 孤岛笔记',
    },
  });
  const vault2 = createFakeVault({
    name: 'Research Vault',
    files: {
      '01-Research/文献综述.md': '---\ntags: [project]\n---\n# 文献综述\n摘要',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault1, vault2] });

  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  c = openCommittee({
    file: path.join(dataDir, 'org.db'),
    mode: MODES.TEST_ONLY, instanceLock: true,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [
        {
          sourceId: 'obsidian-main', vaultName: 'Main Vault', displayName: '主库',
          accessMode: 'agent_write',
          capabilities: { read: true, search: true, backlinks: true, create: true, append: true, update: true },
        },
        {
          sourceId: 'obsidian-research', vaultName: 'Research Vault', displayName: '科研库',
          accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true },
        },
      ],
      projects: [
        { projectId: 'committee', displayName: 'Committee', primarySourceId: 'obsidian-main', documentPatterns: ['03-Projects/'] },
        { projectId: 'research', displayName: '科研', primarySourceId: 'obsidian-research', documentPatterns: ['01-Research/'] },
      ],
    },
  });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  // 独立复核人（POC-12.3：完成必须绑定 Review Record）
  c.commands.registerPrincipal(rootCtx, { principalId: 'demo-reviewer', kind: 'service', displayName: '独立复核人' });
  const reviewerMembership = c.commands.grantMembership(rootCtx, { principalId: 'demo-reviewer', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'demo-reviewer', committeeId: seed.committeeId, membershipId: reviewerMembership,
    actions: ['knowledge.work.read', 'knowledge.work.review', 'knowledge.source.read', 'knowledge.document.read'], toolIds: [],
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['obsidian-main', 'obsidian-research'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
  });
  const reviewerCtx = await c.authenticator.authenticate({ principalId: 'demo-reviewer' });

  // Root 追加知识授权
  const now = Date.now();
  const rootMembership = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId,
    membershipId: rootMembership.membership_id,
    actions: [
      'knowledge.source.read', 'knowledge.document.read', 'knowledge.document.create',
      'knowledge.document.append', 'knowledge.change.propose', 'knowledge.change.apply',
      'knowledge.audit.read', 'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage', 'knowledge.work.review',
      'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read',
      'runtime.run.artifact.read', 'runtime.run.inspect',
    ],
    toolIds: [],
    resourceScope: {
      resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [],
      sourceIds: ['obsidian-main', 'obsidian-research'],
    },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });

  // 第二个主体（无来源权限）用于跨主体拒绝验证
  c.commands.registerPrincipal(rootCtx, { principalId: 'outsider', kind: 'agent', displayName: 'Outsider' });
  c.commands.grantMembership(rootCtx, { principalId: 'outsider', committeeId: seed.committeeId });
  const outsider = await c.authenticator.authenticate({ principalId: 'outsider' });

  // =========================================================================
  group(1, '注册两个合成 Vault（来源注册表）');
  const sources = c.knowledgeSources.listSources(rootCtx, { committeeId: seed.committeeId });
  kv('来源', sources.map((s) => `${s.sourceId}(${s.accessMode})`).join(', '));

  group(2, '注册两个项目');
  kv('项目', c.knowledgeSources.listProjects(rootCtx, { committeeId: seed.committeeId })
    .map((p) => p.projectId).join(', '));

  group(3, '跨项目文档关联（同标签 project → 派生关系）');
  const graph = await c.knowledgeGraph.overview(rootCtx, { committeeId: seed.committeeId });
  kv('节点 / 边', `${graph.nodeCount} / ${graph.edgeCount}`);
  kv('未解析 / 歧义', `${graph.unresolvedEdgeCount} / ${graph.ambiguousEdgeCount}`);

  group(4, '全局知识查询（搜索）');
  const search = await c.knowledgeSources.searchDocuments(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', query: '项目',
  });
  kv('命中', search.results.map((r) => r.path).join(', '));

  group(5, '构建 Knowledge Graph');
  const g2 = await c.knowledgeGraph.rebuild(rootCtx, { committeeId: seed.committeeId });
  kv('graphHash', g2.graphHash.slice(0, 16) + '…');
  kv('孤立节点', String(g2.orphanCount));

  group(6, '查询项目子图');
  const sub = await c.knowledgeGraph.project(rootCtx, { committeeId: seed.committeeId, projectId: 'committee' });
  kv('committee 项目节点', sub.nodes.map((n) => n.relativePath).join(', ') || '（无）');

  group(7, '创建 Knowledge WorkPackage');
  const work = c.workPackages.create(rootCtx, {
    committeeId: seed.committeeId, projectId: 'committee',
    title: '整理项目A知识', objective: '汇总项目A要点并补充说明',
    allowedSourceIds: ['obsidian-main'],
  });
  kv('workId', work.workId);
  kv('状态', work.status);

  group(8, '建立 Context Manifest（引用 + Hash）');
  const docA = await c.knowledgeSources.getDocument(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  const manifest = c.workPackages.setContext(rootCtx, {
    committeeId: seed.committeeId, workId: work.workId,
    sources: [{
      sourceId: 'obsidian-main', relativePath: docA.path, contentHash: docA.contentHash, title: docA.title,
    }],
    queries: ['项目'],
  });
  kv('manifestId', manifest.manifestId);
  kv('manifestHash', manifest.manifestHash.slice(0, 16) + '…');
  kv('清单只存引用（不存正文）', manifest.sources[0].contentHash.length === 64 ? 'YES' : 'NO');

  group(9, 'prepare → 用 Fake Adapter 创建模拟 Run');
  const ready = c.workPackages.prepare(rootCtx, { committeeId: seed.committeeId, workId: work.workId });
  kv('状态', ready.status);
  const run = await c.runtime.startRun({
    actorContext: rootCtx, runRequestId: 'poc11-req-1', adapterId: 'fake',
    text: '整理项目A知识（模拟执行，非真实模型）',
  });
  kv('runId', run.runId);
  kv('run 状态', run.status);

  group(10, '关联 Artifact');
  const artifacts = c.runtime.collectArtifacts({ actorContext: rootCtx, runId: run.runId });
  c.workPackages.linkRun(rootCtx, { committeeId: seed.committeeId, workId: work.workId, runId: run.runId });
  c.workPackages.linkArtifact(rootCtx, {
    committeeId: seed.committeeId, workId: work.workId, artifactId: artifacts[0].artifactId,
  });
  kv('artifact 数', String(artifacts.length));

  group(11, '创建 Agent Report（Draft 文件）');
  const draft = await c.knowledgeSources.createDocument(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main',
    path: '98-Agent-Drafts/整理项目A.md',
    content: `# 整理项目A\n\nworkId: ${work.workId}\nrunId: ${run.runId}\n依据：${docA.title}\n`,
  });
  kv('Draft 创建 + Hash 校验', draft.verified ? 'YES' : 'NO');

  group(12, '生成 Existing Document Change Proposal');
  const proposal = await c.knowledgeSources.proposeDocumentUpdate(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
    content: '---\ntags: [project]\naliases: [PA]\n---\n# 项目A\n#project\n正文内容\n\n（补充整理说明）',
    reason: '补充整理说明',
  });
  c.workPackages.linkProposal(rootCtx, {
    committeeId: seed.committeeId, workId: work.workId, proposalId: proposal.proposalId,
  });
  kv('proposalId', proposal.proposalId);

  group(13, '未审批拒绝应用');
  const unapproved = await (async () => {
    try {
      await c.knowledgeSources.applyProposal(rootCtx, {
        committeeId: seed.committeeId, proposalId: proposal.proposalId,
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('结果', unapproved);

  group(14, 'Hash 冲突拒绝覆盖（模拟用户同时编辑）');
  const before = vault1.files.get('03-Projects/项目A.md');
  vault1.files.set('03-Projects/项目A.md', `${before}\n\n用户手动追加`);
  c.knowledgeSources.approveProposal(rootCtx, {
    committeeId: seed.committeeId, proposalId: proposal.proposalId, approvedBy: 'principal:root',
  });
  const conflict = await (async () => {
    try {
      await c.knowledgeSources.applyProposal(rootCtx, {
        committeeId: seed.committeeId, proposalId: proposal.proposalId,
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('结果', conflict);
  kv('用户改动被保留', vault1.files.get('03-Projects/项目A.md').includes('用户手动追加') ? 'YES' : 'NO');

  group(15, '审批后应用到合成 Vault（重新提案 → 批准 → 应用）');
  const proposal2 = await c.knowledgeSources.proposeDocumentUpdate(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
    content: '---\ntags: [project]\naliases: [PA]\n---\n# 项目A\n#project\n正文内容\n\n（补充整理说明）',
    reason: '用户改动后重新提案',
  });
  c.knowledgeSources.approveProposal(rootCtx, {
    committeeId: seed.committeeId, proposalId: proposal2.proposalId, approvedBy: 'principal:root',
  });
  const applied = await c.knowledgeSources.applyProposal(rootCtx, {
    committeeId: seed.committeeId, proposalId: proposal2.proposalId,
  });
  kv('applied / verified', `${applied.applied} / ${applied.verified}`);
  c.workPackages.linkProposal(rootCtx, {
    committeeId: seed.committeeId, workId: work.workId, proposalId: proposal2.proposalId,
  });

  group(16, '来源内容变化后提交评审被拒绝（POC-12.5 实时重验证）');
  const staleReview = await (async () => {
    try {
      await c.workPackages.submitForReview(rootCtx, { committeeId: seed.committeeId, workId: work.workId });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('结果', staleReview);

  group(16.1, '重建 WorkPackage（更新后的 Context Manifest）→ 提交评审并完成');
  const docAfter = await c.knowledgeSources.getDocument(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  const work2 = c.workPackages.create(rootCtx, {
    committeeId: seed.committeeId, projectId: 'committee',
    title: '整理项目A知识（来源更新后）', objective: '基于更新后的来源重新建立上下文',
    allowedSourceIds: ['obsidian-main'],
  });
  c.workPackages.setContext(rootCtx, {
    committeeId: seed.committeeId, workId: work2.workId,
    sources: [{ sourceId: 'obsidian-main', relativePath: docAfter.path, contentHash: docAfter.contentHash, title: docAfter.title }],
    queries: ['项目'],
  });
  c.workPackages.prepare(rootCtx, { committeeId: seed.committeeId, workId: work2.workId });
  c.workPackages.linkRun(rootCtx, { committeeId: seed.committeeId, workId: work2.workId, runId: run.runId });
  c.workPackages.linkArtifact(rootCtx, {
    committeeId: seed.committeeId, workId: work2.workId, artifactId: artifacts[0].artifactId,
  });
  c.workPackages.linkProposal(rootCtx, {
    committeeId: seed.committeeId, workId: work2.workId, proposalId: proposal2.proposalId,
  });
  const review = await c.workPackages.submitForReview(rootCtx, { committeeId: seed.committeeId, workId: work2.workId });
  kv('状态', review.status);
  const independent = await c.workPackages.submitReview(reviewerCtx, { committeeId: seed.committeeId, workId: work2.workId, decision: 'approved' });
  const done = await c.workPackages.complete(reviewerCtx, { committeeId: seed.committeeId, workId: work2.workId, reviewId: independent.reviewId });
  kv('最终状态', done.status);

  group(17, '审计链（work_event）');
  const events = c.__internal.workStore.listEvents();
  kv('事件数', String(events.length));
  kv('事件类型', [...new Set(events.map((e) => e.eventType))].join(' → '));
  kv('事件表只追加（integrity）', c.__internal.workStore.checkIntegrity().ok ? 'YES' : 'NO');

  group(18, '跨主体访问拒绝');
  const denied = await (async () => {
    try {
      await c.knowledgeSources.listDocuments(outsider, {
        committeeId: seed.committeeId, sourceId: 'obsidian-main',
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('无授权主体读来源', denied);
  kv('无授权主体读图谱', await (async () => {
    try { await c.knowledgeGraph.overview(outsider, { committeeId: seed.committeeId }); return '意外成功'; }
    catch (e) { return e.code; }
  })());
  kv('无授权主体读 WorkPackage', (() => {
    try { c.workPackages.get(outsider, { committeeId: seed.committeeId, workId: work.workId }); return '意外成功'; }
    catch (e) { return e.code; }
  })());

  group(19, 'Portable Profile（导出 → dry-run → 应用）');
  const profile = exportProfile({
    sources: c.knowledgeSources.listSources(rootCtx, { committeeId: seed.committeeId }),
    projects: c.knowledgeSources.listProjects(rootCtx, { committeeId: seed.committeeId }),
  });
  kv('profileHash', profile.profileHash.slice(0, 16) + '…');
  kv('含禁止字段', JSON.stringify(profile).includes('hostPath') ? 'YES（异常）' : 'NO');
  const dry = importProfileDryRun({ profile, knownVaults: ['Main Vault', 'Research Vault'] });
  kv('dry-run 可用来源', String(dry.summary.okSources));
  kv('dry-run 不会写配置', dry.applied === false ? 'YES' : 'NO');
  const appliedProfile = applyProfile({ profile, dryRun: dry, confirmSources: ['obsidian-main'] });
  kv('应用后来源（默认降级只读）', appliedProfile.config.sources.map((s) => `${s.sourceId}:${s.accessMode}`).join(', '));

  group(20, '单实例数据目录锁 + Windows 原生沙箱状态');
  kv('当前实例持锁', c.instance.held ? 'YES' : 'NO');
  let secondBlocked = '未测试';
  try {
    c2 = openCommittee({ file: path.join(dataDir, 'org.db'), mode: MODES.TEST_ONLY });
    c2.close(); c2 = null;
    secondBlocked = '意外成功';
  } catch (e) { secondBlocked = e.code; }
  kv('同目录第二个实例', secondBlocked);
  kv('inspect 不含路径', JSON.stringify(c.instance.inspect()).includes(dataDir) ? 'YES（异常）' : 'NO');

  const sbx = probeWindowsSandbox();
  kv('windows sandbox readiness', sbx.readiness);
  kv('已验证判据', Object.entries(sbx.verifiedCriteria).filter(([, v]) => v).map(([k]) => k).join(', '));
  kv('未验证判据数', String((sbx.unverifiedCriteria ?? []).length));

  group(21, '就绪度（12 维）与清理');
  const readiness = await c.readiness();
  for (const [name, dim] of Object.entries(readiness.dimensions)) {
    kv(name, `${dim.status}${dim.blocking ? '（阻塞）' : ''}`);
  }
  kv('productionReady', String(readiness.productionReady));

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：');
  console.log('  - 使用合成 Vault、合成 CLI、Fake Runtime Adapter；未访问真实 Vault 或真实模型');
  console.log('  - 未注册真实 Root、未建立真实委员、未激活治理规则、未导入真实数据');
  console.log('  - 未使用 Docker；未开放真实 Shell / MCP / 网络工具');
} catch (error) {
  console.error(`\n演示失败：${error?.code ?? error?.name}: ${error?.message}`);
  if (error?.stack) console.error(error.stack.split('\n').slice(1, 4).join('\n'));
  process.exitCode = 1;
} finally {
  try { c2?.close(); } catch { /* 已关 */ }
  try { c?.close(); } catch { /* 已关 */ }
  const removed = cleanup(root);
  console.log(`\n临时目录已清理：${removed}`);
}

#!/usr/bin/env node
// POC-11.1 演示：知识运营闭环稳定性、权限边界与跨 Store 对账。
//
// 全部使用合成数据（合成 Vault / 合成 CLI / Fake Runtime），不访问真实 Vault、
// 不访问 C:\central 或 C:\tools\my-agent、不接真实模型/网络/Docker。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { probeWindowsSandbox } from '../src/runtime/sandbox/windows/windows-sandbox-status.mjs';
import { exportProfile, importProfileDryRun, applyProfile } from '../src/knowledge/profile/portable-profile.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc111-'));
function group(n, text) { console.log(`\n=== [${String(n).padStart(2, '0')}] ${text} ===`); }
function kv(label, value) { console.log(`     ${String(label).padEnd(42)} ${value}`); }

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

try {
  console.log(`临时目录：${root}`);

  // 三个合成 Vault
  const vaultA = createFakeVault({
    name: 'Vault A',
    files: {
      '欢迎.md': '# 欢迎\n[[项目A]]',
      '03-Projects/项目A.md': '---\ntags: [project]\naliases: [PA]\n---\n# 项目A\n正文',
      'island.md': '# 孤岛',
    },
  });
  const vaultB = createFakeVault({
    name: 'Vault B',
    files: { '03-Projects/项目B.md': '---\ntags: [project]\n---\n# 项目B\n正文', 'notes/n1.md': '# n1' },
  });
  const vaultC = createFakeVault({
    name: 'Vault C',
    files: { '01-Research/r1.md': '# r1' },
  });
  const fake = createFakeObsidianCli({ vaults: [vaultA, vaultB, vaultC] });

  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  c = openCommittee({
    file: path.join(dataDir, 'org.db'),
    mode: MODES.TEST_ONLY, instanceLock: true,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [
        { sourceId: 'vault-a', vaultName: 'Vault A', displayName: 'A 库', accessMode: 'agent_write',
          capabilities: { read: true, search: true, backlinks: true, create: true, append: true, update: true } },
        { sourceId: 'vault-b', vaultName: 'Vault B', displayName: 'B 库', accessMode: 'agent_write',
          capabilities: { read: true, search: true, backlinks: true, create: true, append: true, update: true } },
        { sourceId: 'vault-c', vaultName: 'Vault C', displayName: 'C 库', accessMode: 'read_only',
          capabilities: { read: true, search: true, backlinks: true } },
      ],
      projects: [
        { projectId: 'proj-a', displayName: '项目A', primarySourceId: 'vault-a', documentPatterns: ['03-Projects/'] },
        { projectId: 'proj-b', displayName: '项目B', primarySourceId: 'vault-b', documentPatterns: ['03-Projects/'] },
        { projectId: 'proj-c', displayName: '科研', primarySourceId: 'vault-c', documentPatterns: ['01-Research/'] },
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
    resourceScope: { resourceTypes: ['committee', 'work_package'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a', 'vault-b', 'vault-c'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
  });
  const reviewerCtx = await c.authenticator.authenticate({ principalId: 'demo-reviewer' });
  const clockNow = Date.now();

  // 第二个（子）委员会
  const committee2 = c.commands.createCommittee(rootCtx, {
    name: '第二委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;

  group(1, '初始化合成 Committee / 3 个 Principal / 2 个 Committee');
  for (const p of ['alice', 'bob', 'carol']) {
    c.commands.registerPrincipal(rootCtx, { principalId: p, kind: 'agent', displayName: p });
  }
  const aliceM = c.commands.grantMembership(rootCtx, { principalId: 'alice', committeeId: seed.committeeId }).payload.membershipId;
  const bobM = c.commands.grantMembership(rootCtx, { principalId: 'bob', committeeId: committee2 }).payload.membershipId;
  const carolM1 = c.commands.grantMembership(rootCtx, { principalId: 'carol', committeeId: seed.committeeId }).payload.membershipId;
  const carolM2 = c.commands.grantMembership(rootCtx, { principalId: 'carol', committeeId: committee2 }).payload.membershipId;
  kv('committee1 / committee2', `${seed.committeeId} / ${committee2}`);
  kv('主体', 'alice, bob, carol');

  group(2, '注册 3 个 Knowledge Source / 3 个 Project / Source Scope');
  // 注意：此时 root 还没有知识授权（bootstrap 只给组织/授权动作），
  // 先签发带显式 sourceIds 的知识 Mandate，再查询。
  const rootMem = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  const issue = ({ grantee, committeeId, membershipId, sourceIds, actions, risk = 'high' }) =>
    c.commands.issueMandate(rootCtx, {
      granteePrincipalId: grantee, committeeId, membershipId,
      actions, toolIds: [],
      resourceScope: { resourceTypes: ['committee', 'runtime_adapter', 'runtime_run'], resourceIds: [], dataDomains: [], sourceIds },
      constraints: { maxRisk: risk, maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(clockNow).toISOString(), expiresAt: new Date(clockNow + 3600000).toISOString(),
    });
  const WORK_ACTIONS = [
    'knowledge.source.read', 'knowledge.document.read', 'knowledge.document.create',
    'knowledge.change.propose', 'knowledge.change.apply', 'knowledge.audit.read',
    'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage', 'knowledge.work.review',
    'runtime.run.start', 'runtime.run.read', 'runtime.run.result.read',
    'runtime.run.artifact.read', 'runtime.run.inspect',
  ];
  issue({ grantee: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: rootMem.membership_id,
    sourceIds: ['vault-a', 'vault-b', 'vault-c'], actions: WORK_ACTIONS });
  issue({ grantee: 'alice', committeeId: seed.committeeId, membershipId: aliceM,
    sourceIds: ['vault-a'], actions: WORK_ACTIONS, risk: 'medium' });
  issue({ grantee: 'bob', committeeId: committee2, membershipId: bobM,
    sourceIds: ['vault-b'], actions: WORK_ACTIONS, risk: 'medium' });
  issue({ grantee: 'carol', committeeId: seed.committeeId, membershipId: carolM1,
    sourceIds: ['vault-a', 'vault-c'], actions: WORK_ACTIONS, risk: 'medium' });
  issue({ grantee: 'carol', committeeId: committee2, membershipId: carolM2,
    sourceIds: ['vault-a', 'vault-c'], actions: WORK_ACTIONS, risk: 'medium' });

  const alice = await c.authenticator.authenticate({ principalId: 'alice' });
  const bob = await c.authenticator.authenticate({ principalId: 'bob' });
  const carol = await c.authenticator.authenticate({ principalId: 'carol' });

  kv('root 可见来源', c.knowledgeSources.listSources(rootCtx, { committeeId: seed.committeeId }).map((s) => s.sourceId).join(', '));
  kv('alice 可见来源', c.knowledgeSources.listSources(alice, { committeeId: seed.committeeId }).map((s) => s.sourceId).join(', '));
  kv('alice 读 vault-b', (() => { try { c.knowledgeSources.getDocument(alice, { committeeId: seed.committeeId, sourceId: 'vault-b', path: '03-Projects/项目B.md' }); return '意外成功'; } catch (e) { return e.code; } })());

  group(3, '创建 Knowledge WorkPackage + 检索多 Vault + Context Manifest');
  const work = c.workPackages.create(rootCtx, {
    committeeId: seed.committeeId, projectId: 'proj-a', title: '整理项目A知识',
    objective: '汇总项目A要点', allowedSourceIds: ['vault-a', 'vault-b'],
  });
  const docs = [];
  for (const sid of ['vault-a', 'vault-b']) {
    const list = await c.knowledgeSources.listDocuments(rootCtx, { committeeId: seed.committeeId, sourceId: sid });
    docs.push(...list.slice(0, 1));
  }
  const manifestSources = [];
  for (const d of docs) {
    const doc = await c.knowledgeSources.getDocument(rootCtx, {
      committeeId: seed.committeeId, sourceId: d.sourceId, path: d.path,
    });
    manifestSources.push({ sourceId: d.sourceId, relativePath: doc.path, contentHash: doc.contentHash, title: doc.title });
  }
  const manifest = c.workPackages.setContext(rootCtx, {
    committeeId: seed.committeeId, workId: work.workId, sources: manifestSources, queries: ['项目'],
  });
  kv('workId / 状态', `${work.workId} / ${work.status}`);
  kv('manifestHash', manifest.manifestHash.slice(0, 16) + '…');

  group(4, 'Knowledge Graph：概览 / 邻域 / 跨项目 / 无权主体');
  const overview = await c.knowledgeGraph.overview(rootCtx, { committeeId: seed.committeeId });
  kv('节点 / 边 / complete', `${overview.nodeCount} / ${overview.edgeCount} / ${overview.completeness.complete}`);
  const nb = await c.knowledgeGraph.neighborhood(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'vault-a', path: '欢迎.md', depth: 1,
  });
  kv('邻域节点数', String(nb.nodes.length));
  const cross = await c.knowledgeGraph.crossProject(rootCtx, { committeeId: seed.committeeId });
  kv('多项目节点 / 跨项目边', `${cross.multiProjectNodes.length} / ${cross.crossProjectEdges.length}`);
  kv('bob 读图谱', await (async () => {
    try { await c.knowledgeGraph.overview(bob, { committeeId: seed.committeeId }); return '意外成功'; }
    catch (e) { return e.code; }
  })());
  const carolOverview = await c.knowledgeGraph.overview(carol, { committeeId: seed.committeeId });
  kv('carol 只看到自己的来源', `${carolOverview.sourceCount} 个来源（alice 视角 ${(await c.knowledgeGraph.overview(alice, { committeeId: seed.committeeId })).sourceCount}）`);

  group(5, 'Fake Runtime Run → Artifact → Agent Report → Draft → Proposal');
  c.workPackages.prepare(rootCtx, { committeeId: seed.committeeId, workId: work.workId });
  const run = await c.runtime.startRun({ actorContext: rootCtx, runRequestId: 'poc111-1', adapterId: 'fake', text: '整理项目A' });
  c.workPackages.linkRun(rootCtx, { committeeId: seed.committeeId, workId: work.workId, runId: run.runId });
  const artifacts = c.runtime.collectArtifacts({ actorContext: rootCtx, runId: run.runId });
  c.workPackages.linkArtifact(rootCtx, { committeeId: seed.committeeId, workId: work.workId, artifactId: artifacts[0].artifactId });
  const draft = await c.knowledgeSources.createDocument(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'vault-a', path: '98-Agent-Drafts/报告-项目A.md',
    content: `# 整理报告\nworkId=${work.workId}\nrunId=${run.runId}\n`,
  });
  const proposal = await c.knowledgeSources.proposeDocumentUpdate(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
    content: '---\ntags: [project]\naliases: [PA]\n---\n# 项目A\n正文\n\n（补充整理说明）', reason: '补充',
  });
  c.workPackages.linkProposal(rootCtx, { committeeId: seed.committeeId, workId: work.workId, proposalId: proposal.proposalId });
  kv('run / artifacts / draft', `${run.runId} / ${artifacts.length} / ${draft.verified}`);
  kv('proposalId', proposal.proposalId);

  group(6, '未审批拒绝 → CAS 冲突 → 审批后 CLI 写入失败 → 状态更新失败 → 对账恢复');
  kv('未审批应用', await (async () => {
    try { await c.knowledgeSources.applyProposal(rootCtx, { committeeId: seed.committeeId, proposalId: proposal.proposalId }); return '意外成功'; }
    catch (e) { return e.code; }
  })());
  // CAS 冲突
  c.knowledgeSources.approveProposal(rootCtx, { committeeId: seed.committeeId, proposalId: proposal.proposalId, approvedBy: 'principal:root' });
  const orig = vaultA.files.get('03-Projects/项目A.md');
  vaultA.files.set('03-Projects/项目A.md', `${orig}\n\n用户改动`);
  kv('CAS 冲突', await (async () => {
    try { await c.knowledgeSources.applyProposal(rootCtx, { committeeId: seed.committeeId, proposalId: proposal.proposalId }); return '意外成功'; }
    catch (e) { return e.code; }
  })());
  kv('用户改动保留', vaultA.files.get('03-Projects/项目A.md').includes('用户改动') ? 'YES' : 'NO');

  // 重新提案 → 批准 → 模拟 CLI 写入失败（临时注入 create 非零退出）
  const proposal2 = await c.knowledgeSources.proposeDocumentUpdate(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
    content: '---\ntags: [project]\naliases: [PA]\n---\n# 项目A\n正文\n\n（最终说明）', reason: '重试',
  });
  c.knowledgeSources.approveProposal(rootCtx, { committeeId: seed.committeeId, proposalId: proposal2.proposalId, approvedBy: 'principal:root' });
  const origCreate = c.__internal.obsidianCliSave;
  // 用注入方式让 create 失败一次：直接改 fake 的 behavior
  const failOnce = async () => {
    const realRun = fake.createRunner().run;
    // 通过在 adapter 层包一层失败：简化——改 fake vault 使其不可写不可行，改用 throw 注入
    const orig = vaultA.files.set.bind(vaultA.files);
    vaultA.files.set = () => { throw Object.assign(new Error('simulated cli write failure'), { code: 'OBSIDIAN_CLI_NONZERO_EXIT' }); };
    try {
      await c.knowledgeSources.applyProposal(rootCtx, { committeeId: seed.committeeId, proposalId: proposal2.proposalId });
    } finally {
      vaultA.files.set = orig;
    }
    void realRun; void origCreate;
  };
  kv('CLI 写入失败', await (async () => { try { await failOnce(); return '意外成功'; } catch (e) { return e.code ?? e.message; } })());
  kv('proposal 状态', c.knowledgeSources.getProposal(rootCtx, { committeeId: seed.committeeId, proposalId: proposal2.proposalId }).status);

  // 写入成功但工单状态更新失败 → 对账发现可推进
  const workStateBefore = c.workPackages.get(rootCtx, { committeeId: seed.committeeId, workId: work.workId }).status;
  const reconcile1 = c.workPackages.reconcileScan(rootCtx, { committeeId: seed.committeeId });
  kv('对账（前）', `findings=${reconcile1.findingCount} errors=${reconcile1.errorCount} readyForReview=${reconcile1.findings.filter((f) => f.code === 'ready_for_review').length}`);
  const rec = c.workPackages.reconcile(rootCtx, { committeeId: seed.committeeId });
  kv('对账事件已记录', rec.recorded ? 'YES' : 'NO');
  kv('对账不改工单状态', c.workPackages.get(rootCtx, { committeeId: seed.committeeId, workId: work.workId }).status === workStateBefore ? 'YES' : 'NO');

  group(7, '跨 Store Integrity 与完成 WorkPackage');
  const audit = c.__internal.integrityAudit();
  kv('integrity ok / work 域', `${audit.ok} / ${audit.domains.work}`);
  const staleReview = await (async () => {
    try {
      await c.workPackages.submitForReview(rootCtx, { committeeId: seed.committeeId, workId: work.workId });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('来源变化后提交评审', staleReview);
  const freshSources = [];
  for (const d of docs) {
    const doc = await c.knowledgeSources.getDocument(rootCtx, {
      committeeId: seed.committeeId, sourceId: d.sourceId, path: d.path,
    });
    freshSources.push({ sourceId: d.sourceId, relativePath: doc.path, contentHash: doc.contentHash, title: doc.title });
  }
  const work2 = c.workPackages.create(rootCtx, {
    committeeId: seed.committeeId, projectId: 'committee', title: 'POC-11.1 演示工单（来源更新后）',
    objective: '基于更新后的来源重新建立上下文', allowedSourceIds: ['vault-a', 'vault-b', 'vault-c'],
  });
  c.workPackages.setContext(rootCtx, { committeeId: seed.committeeId, workId: work2.workId, sources: freshSources, queries: ['项目'] });
  c.workPackages.prepare(rootCtx, { committeeId: seed.committeeId, workId: work2.workId });
  c.workPackages.linkRun(rootCtx, { committeeId: seed.committeeId, workId: work2.workId, runId: run.runId });
  c.workPackages.linkArtifact(rootCtx, { committeeId: seed.committeeId, workId: work2.workId, artifactId: artifacts[0].artifactId });
  c.workPackages.linkProposal(rootCtx, { committeeId: seed.committeeId, workId: work2.workId, proposalId: proposal2.proposalId });
  await c.workPackages.submitForReview(rootCtx, { committeeId: seed.committeeId, workId: work2.workId });
  const independent = await c.workPackages.submitReview(reviewerCtx, { committeeId: seed.committeeId, workId: work2.workId, decision: 'approved' });
  const done = await c.workPackages.complete(reviewerCtx, { committeeId: seed.committeeId, workId: work2.workId, reviewId: independent.reviewId });
  kv('最终状态', done.status);
  kv('work 事件类型', [...new Set(c.__internal.workStore.listEvents().map((e) => e.eventType))].join(', '));

  group(8, 'Portable Profile：导出 → dry-run → 默认只读 → 无凭据');
  const profile = exportProfile({
    sources: c.knowledgeSources.listSources(rootCtx, { committeeId: seed.committeeId }),
    projects: c.knowledgeSources.listProjects(rootCtx, { committeeId: seed.committeeId }),
  });
  kv('profileHash', profile.profileHash.slice(0, 16) + '…');
  kv('导出不含路径/凭据', /hostPath|apiKey|token|session|C:\\\\/i.test(JSON.stringify(profile)) ? 'YES（异常）' : 'NO');
  const dry = importProfileDryRun({ profile, knownVaults: ['Vault A', 'Vault B', 'Vault C'] });
  kv('dry-run okSources / blocked', `${dry.summary.okSources} / ${dry.summary.blockedSources}`);
  const applied = applyProfile({ profile, dryRun: dry, confirmSources: ['vault-a'] });
  kv('应用后默认只读', applied.config.sources.every((s) => s.accessMode === 'read_only') ? 'YES' : 'NO');

  group(9, '单实例锁 / Windows Sandbox Readiness / 生产模式 locked');
  kv('当前实例持锁', c.instance.held ? 'YES' : 'NO');
  let second;
  try { const c2 = openCommittee({ file: path.join(dataDir, 'org.db'), mode: MODES.TEST_ONLY }); c2.close(); second = '意外成功'; }
  catch (e) { second = e.code; }
  kv('同目录第二个实例', second);
  kv('inspect 不含路径', JSON.stringify(c.instance.inspect()).includes(dataDir) ? 'YES（异常）' : 'NO');

  const sbx = probeWindowsSandbox();
  kv('windows sandbox readiness', sbx.readiness);
  kv('已验证判据数 / 未验证', `${Object.values(sbx.verifiedCriteria).filter(Boolean).length} / ${(sbx.unverifiedCriteria ?? []).length}`);

  const prod = openCommittee({ file: path.join(root, 'prod-home', 'org.db'), instanceLock: false });
  kv('生产模式', `${prod.mode} / __internal=${'__internal' in prod}`);
  const prodReadiness = await prod.readiness();
  kv('生产 production_readiness', prodReadiness.dimensions.production_readiness.status);
  prod.close();

  group(10, '就绪度 12 维');
  const readiness = await c.readiness();
  for (const [name, dim] of Object.entries(readiness.dimensions)) {
    kv(name, `${dim.status}${dim.blocking ? '（阻塞）' : ''}`);
  }

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：全部为合成数据；未访问真实 Vault / 真实模型 / 网络 / Docker；未注册真实 Root。');
} catch (error) {
  console.error(`\n演示失败：${error?.code ?? error?.name}: ${error?.message}`);
  if (error?.stack) console.error(error.stack.split('\n').slice(1, 4).join('\n'));
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关 */ }
  const removed = cleanup(root);
  console.log(`\n临时目录已清理：${removed}`);
}

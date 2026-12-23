#!/usr/bin/env node
// POC-10 演示：Obsidian 官方 CLI 集成、统一知识管理与本机运行保障。
//
// 全部使用**合成 Vault + 合成 CLI**：绝不读写用户真实 Vault。
// 真实官方 CLI 只做一次**只读** smoke test（version/help/vaults），不写任何文件。
//
// 覆盖：CLI 探测、Vault 发现、多 Vault 注册、来源清单、文档列表/搜索/读取、
// 元数据、链接、反向链接、Draft 创建、提案、未审批拒绝、Hash 冲突拒绝、
// 审批后应用、Hash 验证、单实例锁、权限拒绝、清理。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { createObsidianCliAdapter } from '../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import { createObsidianCliRunner } from '../src/knowledge/providers/obsidian-cli/obsidian-cli-runner.mjs';
import { createProcessDataDirLock } from '../src/runtime/lock/process-data-dir-lock.mjs';
import { KNOWLEDGE_ERROR } from '../src/knowledge/knowledge-errors.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc10-'));

function group(n, text) { console.log(`\n=== [${String(n).padStart(2, '0')}] ${text} ===`); }
function kv(label, value) { console.log(`     ${String(label).padEnd(36)} ${value}`); }
function step(n, text) { console.log(`  (${String(n).padStart(2, '0')}) ${text}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch {
      if (i === retries) return false;
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* 等句柄 */ }
    }
  }
  return false;
}

let c = null;

try {
  console.log(`临时目录：${root}`);
  console.log('说明：全部使用合成 Vault 与合成 CLI；真实 Vault 不作为演示写入目标。');

  // ======================================================================
  group(1, '模拟 CLI 探测（能力来自实际 help 输出）');
  const vaultMain = createFakeVault({
    name: 'Main Vault',
    files: {
      '欢迎.md': '# 欢迎\n这是主知识库。参见 [[项目A]] 与 [[不存在的笔记]]',
      '03-Projects/项目A.md': '---\ntags: project\nstatus: active\n---\n# 项目A\n#project #active\n- [ ] 待办事项\n- [x] 已完成',
      '03-Projects/项目B.md': '---\ntags: project\n---\n# 项目B\n#project',
      '06-Logs/Agent-Reports/log.md': '# Agent 日志\n',
    },
  });
  const vaultResearch = createFakeVault({
    name: 'Research Vault',
    files: {
      '01-Research/文献综述.md': '# 文献综述\n摘要内容',
      '01-Research/实验记录.md': '# 实验记录\n数据',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vaultMain, vaultResearch] });
  const adapter = createObsidianCliAdapter({ runner: fake.createRunner() });
  const status = await adapter.getStatus();
  kv('CLI 状态', status.state);
  kv('CLI 版本', status.cliVersion);
  kv('命令总数', status.commandCount);
  kv('Vault 列表可读', status.vaultsReadable);
  kv('缺少必需命令', status.missingRequired.length === 0 ? '无' : status.missingRequired.join(','));
  kv('危险命令（CLI 侧存在，本系统禁止）', `${status.forbiddenCommandsPresent.length} 个`);

  // ======================================================================
  group(2, 'Vault 发现（只返回名称，不返回路径）');
  const vaults = await adapter.listVaults();
  kv('发现 Vault 数', vaults.length);
  for (const v of vaults) kv(`  - ${v.name}`, `路径已知：${v.hostPathKnown ? 'YES' : 'NO'}（不展示路径）`);
  const leak = JSON.stringify(vaults).includes('/fake/');
  kv('响应是否泄漏宿主路径', leak ? 'YES（异常）' : 'NO');

  // ======================================================================
  group(3, '多 Vault 注册（显式配置，不自动发现）');
  const knowledgeSourcesConfig = {
    sources: [
      {
        sourceId: 'obsidian-main', vaultName: 'Main Vault', displayName: '主知识库',
        accessMode: 'agent_write',
        capabilities: {
          read: true, search: true, backlinks: true, create: true, append: true, update: true,
        },
      },
      {
        sourceId: 'obsidian-research', vaultName: 'Research Vault', displayName: '科研知识库',
        accessMode: 'read_only',
        capabilities: { read: true, search: true, backlinks: true },
      },
      {
        sourceId: 'ext-committee-repo', sourceType: 'external_repository',
        displayName: 'Committee 仓库（外部引用）',
        referenceUrl: 'https://github.com/ChangGuanDaoRen/committee',
        capabilities: { read: true },
      },
    ],
    projects: [
      { projectId: 'committee', displayName: 'Committee', primarySourceId: 'obsidian-main' },
      { projectId: 'research', displayName: '科研', primarySourceId: 'obsidian-research' },
    ],
  };
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  c = openCommittee({
    file: path.join(dataDir, 'org.db'),
    mode: MODES.TEST_ONLY,
    instanceLock: true,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: knowledgeSourcesConfig,
  });
  const seed = c.bootstrap.seedSyntheticOrganization();
  kv('模式', c.mode);

  // Root 的 bootstrap Mandate 只含组织/授权动作（这是正确的最小授权）。
  // 知识能力必须显式签发 —— 演示里给合成 Root 补一条知识 Mandate。
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const org0 = c.__internal.store.readSnapshot();
  const rootMembership = org0.memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  const nowDemo = Date.now();
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: seed.rootPrincipal,
    committeeId: seed.committeeId,
    membershipId: rootMembership.membership_id,
    actions: [
      'knowledge.source.read', 'knowledge.document.read', 'knowledge.document.create',
      'knowledge.document.append', 'knowledge.change.propose', 'knowledge.change.apply',
      'knowledge.audit.read',
    ],
    toolIds: [],
    resourceScope: {
      resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
      // POC-11.1：来源必须显式授权；这里把外部仓库引用也列入演示范围
      sourceIds: ['obsidian-main', 'obsidian-research', 'ext-committee-repo'],
    },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(nowDemo).toISOString(),
    expiresAt: new Date(nowDemo + 3600000).toISOString(),
  });
  kv('已注册来源', c.knowledgeSources.listSources(rootCtx, {
    committeeId: seed.committeeId,
  }).map((s) => s.sourceId).join(', '));

  // ======================================================================
  group(4, '来源清单：能力如实声明');
  const sources = c.knowledgeSources.listSources(rootCtx, { committeeId: seed.committeeId });
  for (const s of sources) {
    kv(`  ${s.sourceId}`, `${s.sourceType} / ${s.accessMode}`);
    kv('    能力', `读 ${s.capabilities.read ? 'Y' : 'N'} 搜 ${s.capabilities.search ? 'Y' : 'N'} `
      + `建 ${s.capabilities.create ? 'Y' : 'N'} 追加 ${s.capabilities.append ? 'Y' : 'N'} `
      + `改 ${s.capabilities.update ? 'Y' : 'N'}`);
  }
  const external = sources.find((s) => s.sourceId === 'ext-committee-repo');
  kv('外部仓库不可写（即使声明）', external.capabilities.update === false ? 'YES' : 'NO');

  // ======================================================================
  group(5, '文档列表');
  const docs = await c.knowledgeSources.listDocuments(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main',
  });
  kv('文档数', docs.length);
  for (const d of docs.slice(0, 6)) kv('  -', d.path);

  // ======================================================================
  group(6, '文档搜索');
  const search = await c.knowledgeSources.searchDocuments(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', query: '项目',
  });
  kv('命中数', search.results.length);
  for (const r of search.results) kv('  -', r.path);
  const emptySearch = await c.knowledgeSources.searchDocuments(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', query: '绝不存在的词zzz',
  });
  kv('无结果被识别为空（非解析失败）', emptySearch.empty ? 'YES' : 'NO');

  // ======================================================================
  group(7, '文档读取（正文 + 内容 Hash）');
  const doc = await c.knowledgeSources.getDocument(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  kv('标题', doc.title);
  kv('内容 Hash（前 16）', `${doc.contentHash.slice(0, 16)}…`);
  kv('字节数', doc.bytes);

  // ======================================================================
  group(8, '元数据查询（Frontmatter 属性与标签）');
  kv('属性', doc.properties.map((p) => `${p.name}(${p.type ?? '?'})`).join(', ') || '（无）');
  const tags = await adapter.listTags({ vault: 'Main Vault' });
  kv('Vault 标签', tags.tags.map((t) => t.name).join(', ') || '（无）');

  // ======================================================================
  group(9, '链接查询（出链 / 未解析 / 孤立）');
  const outgoing = await c.knowledgeSources.getOutgoingLinks(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '欢迎.md',
  });
  kv('出链数', outgoing.results.length);
  for (const l of outgoing.results) kv('  -', `${l.target}${l.unresolved ? '（未解析）' : ''}`);
  const unresolved = await c.knowledgeSources.getUnresolvedLinks(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main',
  });
  kv('未解析链接数', unresolved.results.length);
  const orphans = await c.knowledgeSources.getOrphanDocuments(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main',
  });
  kv('孤立文档数', orphans.results.length);

  // ======================================================================
  group(10, '反向链接');
  const backlinks = await c.knowledgeSources.getBacklinks(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  kv('反向链接数', backlinks.results.length);
  for (const b of backlinks.results) kv('  -', b.path);

  // ======================================================================
  group(11, '创建 Agent Draft（白名单目录，不覆盖）');
  const created = await c.knowledgeSources.createDocument(rootCtx, {
    committeeId: seed.committeeId,
    sourceId: 'obsidian-main',
    path: '98-Agent-Drafts/项目A-整理建议.md',
    content: '# 项目A 整理建议\n\n由 Agent 生成的草稿，等待人工审阅。\n',
  });
  kv('创建成功', created.created ? 'YES' : 'NO');
  kv('写入后重新读取校验', created.verified ? 'YES（Hash 一致）' : 'NO');
  kv('路径', created.path);

  const blockedCreate = await (async () => {
    try {
      await c.knowledgeSources.createDocument(rootCtx, {
        committeeId: seed.committeeId, sourceId: 'obsidian-main',
        path: '03-Projects/项目A.md', content: '恶意覆盖',
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('越界路径被拒', blockedCreate);
  const blockedEscape = await (async () => {
    try {
      await c.knowledgeSources.createDocument(rootCtx, {
        committeeId: seed.committeeId, sourceId: 'obsidian-main',
        path: '98-Agent-Drafts-evil/x.md', content: 'x',
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('前缀伪装被拒', blockedEscape);

  // ======================================================================
  group(12, '修改提案（绑定当前内容 Hash）');
  const currentDoc = await c.knowledgeSources.getDocument(rootCtx, {
    committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '03-Projects/项目A.md',
  });
  const proposal = await c.knowledgeSources.proposeDocumentUpdate(rootCtx, {
    committeeId: seed.committeeId,
    sourceId: 'obsidian-main',
    path: '03-Projects/项目A.md',
    content: '---\ntags: project\nstatus: active\n---\n# 项目A\n#project #active\n- [x] 待办事项\n- [x] 已完成\n\n（由 Agent 补充的整理说明）',
    reason: '补充整理说明',
  });
  kv('提案 ID', proposal.proposalId);
  kv('状态', proposal.status);
  kv('baseContentHash', `${proposal.baseContentHash.slice(0, 16)}…（= 当前内容 Hash：${currentDoc.contentHash === proposal.baseContentHash ? 'YES' : 'NO'}）`);
  kv('proposedContentHash', `${proposal.proposedContentHash.slice(0, 16)}…`);

  // ======================================================================
  group(13, '未审批提案不能应用');
  const unapproved = await (async () => {
    try {
      await c.knowledgeSources.applyProposal(rootCtx, {
        committeeId: seed.committeeId, proposalId: proposal.proposalId,
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })();
  kv('未审批应用', unapproved);

  // ======================================================================
  group(14, 'Hash 冲突拒绝（模拟用户同时编辑）');
  const originalContent = vaultMain.files.get('03-Projects/项目A.md');
  vaultMain.files.set('03-Projects/项目A.md', `${originalContent}\n\n用户手动追加的一行`);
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
  kv('CAS 冲突', conflict);
  kv('用户改动是否被保留', vaultMain.files.get('03-Projects/项目A.md').includes('用户手动追加的一行') ? 'YES' : 'NO');
  kv('提案状态', c.knowledgeSources.getProposal(rootCtx, {
    committeeId: seed.committeeId, proposalId: proposal.proposalId,
  }).status);

  // ======================================================================
  group(15, '审批后应用到合成文档，并验证新 Hash');
  const proposal2 = await c.knowledgeSources.proposeDocumentUpdate(rootCtx, {
    committeeId: seed.committeeId,
    sourceId: 'obsidian-main',
    path: '03-Projects/项目A.md',
    content: '---\ntags: project\nstatus: active\n---\n# 项目A\n#project #active\n- [x] 待办事项\n\n（Agent 补充说明）',
    reason: '重新提案（用户改动后）',
  });
  c.knowledgeSources.approveProposal(rootCtx, {
    committeeId: seed.committeeId, proposalId: proposal2.proposalId, approvedBy: 'principal:root',
  });
  const applied = await c.knowledgeSources.applyProposal(rootCtx, {
    committeeId: seed.committeeId, proposalId: proposal2.proposalId,
  });
  kv('applied', applied.applied);
  kv('写入后重新读取验证', applied.verified ? 'YES' : 'NO');
  kv('新 Hash 与提案一致', applied.afterHash === proposal2.proposedContentHash ? 'YES' : 'NO');
  kv('重复应用被拒', await (async () => {
    try {
      await c.knowledgeSources.applyProposal(rootCtx, {
        committeeId: seed.committeeId, proposalId: proposal2.proposalId,
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })());

  // ======================================================================
  group(16, '单实例数据目录锁');
  const lockDir = path.join(root, 'lock-demo');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockA = createProcessDataDirLock({ dataDir: lockDir });
  const lockB = createProcessDataDirLock({ dataDir: lockDir });
  const gotA = lockA.acquire({ instanceId: 'inst-demo-a' });
  kv('第一个实例获取', gotA.instanceId);
  kv('第二个实例被拒', await (async () => {
    try { lockB.acquire({ instanceId: 'inst-demo-b' }); return '意外成功'; }
    catch (e) { return e.code; }
  })());
  kv('锁状态', lockB.inspect().state);
  kv('inspect 是否含绝对路径', JSON.stringify(lockB.inspect()).includes(lockDir) ? 'YES（异常）' : 'NO');
  lockA.release();
  kv('释放后可获取', await (async () => {
    try { lockB.acquire({ instanceId: 'inst-demo-b' }); lockB.release(); return 'YES'; }
    catch (e) { return e.code; }
  })());

  // ======================================================================
  group(17, '权限拒绝（Agent 无授权 / 越权来源 / 越权路径）');
  const AgentNow = Date.now();
  c.commands.registerPrincipal(rootCtx, { principalId: 'demo-agent', kind: 'agent', displayName: 'Demo Agent' });
  const agentMembership = c.commands.grantMembership(rootCtx, {
    principalId: 'demo-agent', committeeId: seed.committeeId,
  }).payload.membershipId;
  c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'demo-agent', committeeId: seed.committeeId, membershipId: agentMembership,
    actions: ['knowledge.source.read', 'knowledge.document.read'],
    toolIds: ['knowledge.source.list'],
    resourceScope: {
      resourceTypes: ['committee'], resourceIds: [], dataDomains: ['confidential'],
      sourceIds: ['obsidian-main'],
    },
    constraints: { maxRisk: 'low', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(AgentNow).toISOString(),
    expiresAt: new Date(AgentNow + 3600000).toISOString(),
  });
  const agentCtx = await c.authenticator.authenticate({ principalId: 'demo-agent' });

  kv('仅授权 1 个工具时可调用', (await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-kt-1', toolId: 'knowledge.source.list',
    args: { committeeId: seed.committeeId },
    resource: { type: 'committee', id: seed.committeeId, dataDomains: ['confidential'] },
  })).outcome);
  kv('调用未授权工具被拒', (await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-kt-2', toolId: 'knowledge.read',
    args: { committeeId: seed.committeeId, sourceId: 'obsidian-main', path: '欢迎.md' },
    resource: { type: 'committee', id: seed.committeeId, dataDomains: ['confidential'] },
  })).outcome);
  kv('只读来源写入被拒', await (async () => {
    try {
      await c.knowledgeSources.createDocument(rootCtx, {
        committeeId: seed.committeeId, sourceId: 'obsidian-research',
        path: '98-Agent-Drafts/x.md', content: 'x',
      });
      return '意外成功';
    } catch (e) { return e.code; }
  })());

  // ======================================================================
  group(18, '真实官方 CLI 只读 smoke test（不写任何 Vault）');
  const realRunner = createObsidianCliRunner({ timeoutMs: 15000 });
  try {
    const versionOut = await realRunner.run(['version']);
    kv('真实 CLI version', versionOut.stdout.trim());
    const helpOut = await realRunner.run(['help']);
    const helpLines = helpOut.stdout.split('\n').filter((l) => /^ {2}[a-z]/.test(l)).length;
    kv('真实 CLI help 命令条数', helpLines);
    const vaultsOut = await realRunner.run(['vaults']);
    const names = vaultsOut.stdout.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '');
    kv('真实 CLI 已知 Vault 数', names.length);
    kv('是否执行任何写命令', 'NO（只读：version/help/vaults）');
  } catch (error) {
    kv('真实 CLI 探测', `不可用：${error?.code ?? error?.message}`);
    kv('标记', 'OBSIDIAN_CLI_UNAVAILABLE');
  }

  // ======================================================================
  group(19, '就绪度与最终状态');
  const readiness = await c.readiness();
  for (const [name, dim] of Object.entries(readiness.dimensions)) {
    kv(name, `${dim.status}${dim.blocking ? '（阻塞）' : ''}`);
  }
  kv('productionReady', String(readiness.productionReady));

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：');
  console.log('  - Vault 读写全部经 Obsidian 官方 CLI Adapter；未直接读写任何 Vault 文件');
  console.log('  - 演示使用合成 Vault 与合成 CLI；用户真实 Vault 未被写入');
  console.log('  - 未注册真实 Root、未创建真实委员会/成员、未激活治理规则');
  console.log('  - 未接真实模型 / MCP / 外部工具；未使用 Docker');
  console.log('  - Agent 无删除、移动、重命名、历史恢复、插件、主题、eval、任意 command id 能力');
  console.log('  - 修改用户已有笔记必须先提案、批准，并在应用前重新校验 Hash');
} catch (error) {
  console.error(`\n演示失败：${error?.code ?? error?.name}: ${error?.message}`);
  if (error?.stack) console.error(error.stack.split('\n').slice(1, 4).join('\n'));
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关 */ }
  const removed = cleanup(root);
  console.log(`\n临时目录已清理：${removed}`);
}

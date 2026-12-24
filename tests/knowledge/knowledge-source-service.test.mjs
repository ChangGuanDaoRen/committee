// 知识来源服务与变更提案测试（POC-10）。
//
// 覆盖：
//   SR1–SR12   Source Registry：ID 规则、能力如实声明、只读/可写、项目注册、路径根匹配
//   KS1–KS12   只读操作：列表、状态、读取、搜索、链接、项目
//   PW1–PW16   写入与提案：白名单、只读拒绝、创建不覆盖、提案 CAS、审批、应用、Hash 校验
//
// [INTEGRATION]：真实 Knowledge Store（SQLite）+ 合成 Obsidian CLI。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSourceRegistry, ACCESS_MODE, SOURCE_TYPE, isPathUnderRoot,
} from '../../src/knowledge/sources/source-registry.mjs';
import { createKnowledgeSourceService } from '../../src/knowledge/sources/knowledge-source-service.mjs';
import { openKnowledgeStore } from '../../src/knowledge/knowledge-store.mjs';
import { createObsidianCliAdapter } from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { KNOWLEDGE_ERROR } from '../../src/knowledge/knowledge-errors.mjs';
import { MAX_OBSIDIAN_CLI_WRITE_BYTES } from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-command-policy.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

function fullCaps() {
  return { read: true, search: true, backlinks: true, create: true, append: true, update: true };
}

/** 建一套完整的合成环境。 */
function setup(t, { accessMode = ACCESS_MODE.AGENT_WRITE, files = null } = {}) {
  const dir = tmpDir(t, 'committee-ks-');
  const store = openKnowledgeStore({ file: path.join(dir, 'knowledge.db') });
  t.after(() => { try { store.close(); } catch { /* 已关 */ } });

  const vault = createFakeVault({
    name: 'Demo Vault',
    files: files ?? {
      '欢迎.md': '# 欢迎\n正文内容 [[项目A]]',
      '03-Projects/项目A.md': '---\ntags: project\n---\n# 项目A\n#project\n- [ ] 待办',
      '06-Logs/Agent-Reports/log.md': '# 日志\n',
      '98-Agent-Drafts/existing.md': '# 已有草稿\n',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const adapter = createObsidianCliAdapter({ runner: fake.createRunner() });
  const registry = createSourceRegistry({
    sources: [{
      sourceId: 'obsidian-demo',
      sourceType: SOURCE_TYPE.OBSIDIAN_VAULT,
      displayName: '演示库',
      vaultName: 'Demo Vault',
      accessMode,
      capabilities: accessMode === ACCESS_MODE.AGENT_WRITE ? fullCaps() : { read: true, search: true, backlinks: true },
    }, {
      sourceId: 'ext-repo',
      sourceType: SOURCE_TYPE.EXTERNAL_REPOSITORY,
      displayName: '外部仓库',
      referenceUrl: 'https://example.invalid/repo',
      capabilities: { read: true },
    }],
    projects: [{
      projectId: 'proj-a', displayName: '项目A', primarySourceId: 'obsidian-demo',
    }],
  });
  const svc = createKnowledgeSourceService({
    sourceRegistry: registry, adapter, knowledgeStore: store,
  });
  return { dir, store, vault, fake, adapter, registry, svc };
}

// ===========================================================================
// Source Registry
// ===========================================================================

test('SR1：sourceId 规则（小写/数字/_/-，3-64）', () => {
  const reg = createSourceRegistry();
  for (const bad of ['AB', 'a', 'A-b-c', 'has space', '中文', 'a'.repeat(65)]) {
    assert.throws(() => reg.registerSource({ sourceId: bad, vaultName: 'V' }), `${bad} 应被拒绝`);
  }
  const ok = reg.registerSource({ sourceId: 'obsidian-vault-main', vaultName: 'V' });
  assert.equal(ok.sourceId, 'obsidian-vault-main');
});

test('SR2：重复注册被拒绝', () => {
  const reg = createSourceRegistry({ sources: [{ sourceId: 'obsidian-a', vaultName: 'V' }] });
  assert.throws(() => reg.registerSource({ sourceId: 'obsidian-a', vaultName: 'V2' }),
    /重复注册/);
});

test('SR3：Obsidian 来源必须给出 vaultName', () => {
  const reg = createSourceRegistry();
  assert.throws(() => reg.registerSource({ sourceId: 'obsidian-a' }), /vaultName/);
});

test('SR4：外部仓库必须给出 referenceUrl', () => {
  const reg = createSourceRegistry();
  assert.throws(() => reg.registerSource({
    sourceId: 'ext-a', sourceType: SOURCE_TYPE.EXTERNAL_REPOSITORY,
  }), /referenceUrl/);
});

test('SR5：外部仓库永不具备写能力（即使声明）', () => {
  const reg = createSourceRegistry();
  const s = reg.registerSource({
    sourceId: 'ext-a',
    sourceType: SOURCE_TYPE.EXTERNAL_REPOSITORY,
    referenceUrl: 'https://example.invalid/x',
    accessMode: ACCESS_MODE.AGENT_WRITE,
    capabilities: fullCaps(),
  });
  assert.equal(s.capabilities.create, false);
  assert.equal(s.capabilities.append, false);
  assert.equal(s.capabilities.update, false);
  assert.equal(s.capabilities.search, false);
});

test('SR6：只读来源即使声明 create 也被强制为 false', () => {
  const reg = createSourceRegistry();
  const s = reg.registerSource({
    sourceId: 'obsidian-ro', vaultName: 'V', accessMode: ACCESS_MODE.READ_ONLY,
    capabilities: fullCaps(),
  });
  assert.equal(s.capabilities.read, true);
  assert.equal(s.capabilities.create, false);
  assert.equal(s.capabilities.append, false);
  assert.equal(s.capabilities.update, false);
});

test('SR7：可写来源未声明能力时默认 false（不虚报）', () => {
  const reg = createSourceRegistry();
  const s = reg.registerSource({
    sourceId: 'obsidian-w', vaultName: 'V', accessMode: ACCESS_MODE.AGENT_WRITE,
  });
  assert.equal(s.capabilities.create, false);
  assert.equal(s.capabilities.append, false);
  assert.equal(s.capabilities.update, false);
});

test('SR8：默认写入根', () => {
  const reg = createSourceRegistry();
  const s = reg.registerSource({ sourceId: 'obsidian-w', vaultName: 'V' });
  assert.deepEqual([...s.writePolicy.draftRoots], ['98-Agent-Drafts/']);
  assert.deepEqual([...s.writePolicy.managedRoots], ['06-Logs/Agent-Reports/']);
});

test('SR9：写入根不允许绝对路径或 ..', () => {
  const reg = createSourceRegistry();
  for (const bad of ['C:/x/', '/x/', 'a/../b/', 'a\\b']) {
    assert.throws(() => reg.registerSource({
      sourceId: 'obsidian-w', vaultName: 'V', writePolicy: { draftRoots: [bad] },
    }), `写入根 ${bad} 应被拒绝`);
  }
});

test('SR10：路径根匹配有边界保护（防前缀伪装）', () => {
  assert.equal(isPathUnderRoot('98-Agent-Drafts/a.md', '98-Agent-Drafts/'), true);
  assert.equal(isPathUnderRoot('98-Agent-Drafts/sub/a.md', '98-Agent-Drafts/'), true);
  assert.equal(isPathUnderRoot('98-Agent-Drafts-evil/a.md', '98-Agent-Drafts/'), false);
  assert.equal(isPathUnderRoot('98-Agent-Drafts/', '98-Agent-Drafts/'), false);
  assert.equal(isPathUnderRoot('other/a.md', '98-Agent-Drafts/'), false);
});

test('SR11：项目注册校验引用来源存在', () => {
  const reg = createSourceRegistry({ sources: [{ sourceId: 'obsidian-a', vaultName: 'V' }] });
  assert.throws(() => reg.registerProject({ projectId: 'p1', primarySourceId: 'ghost' }),
    /未注册来源/);
  const p = reg.registerProject({ projectId: 'p1', primarySourceId: 'obsidian-a' });
  assert.equal(p.projectId, 'p1');
});

test('SR12：对外列表不含路径类字段', () => {
  const { registry } = { registry: createSourceRegistry({
    sources: [{ sourceId: 'obsidian-a', vaultName: 'V', displayName: 'A' }],
  }) };
  for (const s of registry.list()) {
    const text = JSON.stringify(s);
    assert.equal(text.includes('hostPath'), false);
    assert.equal(text.includes('C:\\\\'), false);
    assert.equal('writePolicy' in s, false, 'writePolicy 只在内部需要，不对外暴露');
  }
});

// ===========================================================================
// 只读操作
// ===========================================================================

test('KS1：列出来源与状态', async (t) => {
  const { svc } = setup(t);
  const list = svc.listSources();
  assert.deepEqual(list.map((s) => s.sourceId).sort(), ['ext-repo', 'obsidian-demo']);
  const status = await svc.getSourceStatus('obsidian-demo');
  assert.equal(status.vault.resolved, true);
  assert.equal(status.cli.state, 'ready');
  assert.equal(status.accessMode, ACCESS_MODE.AGENT_WRITE);
});

test('KS2：未注册来源被拒绝', async (t) => {
  const { svc } = setup(t);
  await assert.rejects(() => svc.getSourceStatus('ghost'),
    (e) => e.code === KNOWLEDGE_ERROR.SOURCE_NOT_FOUND || e.code === 'OBSIDIAN_VAULT_UNKNOWN');
});

test('KS3：列出文档', async (t) => {
  const { svc } = setup(t);
  const docs = await svc.listDocuments({ sourceId: 'obsidian-demo' });
  assert.ok(docs.some((d) => d.path === '欢迎.md'));
  assert.equal(docs[0].sourceId, 'obsidian-demo');
});

test('KS4：读取文档带标题、属性、修改时间', async (t) => {
  const { svc } = setup(t);
  const doc = await svc.getDocument({ sourceId: 'obsidian-demo', path: '03-Projects/项目A.md' });
  assert.equal(doc.title, '项目A');
  assert.ok(doc.properties.some((p) => p.name === 'tags'));
  assert.ok(doc.contentHash.length === 64);
});

test('KS5：搜索（含空结果）', async (t) => {
  const { svc } = setup(t);
  const hit = await svc.searchDocuments({ sourceId: 'obsidian-demo', query: '项目A' });
  assert.ok(hit.results.length > 0);
  const miss = await svc.searchDocuments({ sourceId: 'obsidian-demo', query: 'zzz-绝不存在' });
  assert.equal(miss.empty, true);
  assert.deepEqual(miss.results, []);
});

test('KS6：反向链接与出链', async (t) => {
  const { svc } = setup(t);
  const back = await svc.getBacklinks({ sourceId: 'obsidian-demo', path: '03-Projects/项目A.md' });
  assert.ok(back.results.some((r) => r.path === '欢迎.md'));
  const out = await svc.getOutgoingLinks({ sourceId: 'obsidian-demo', path: '欢迎.md' });
  assert.equal(out.results[0].target, '项目A');
});

test('KS7：未解析链接与孤立文档', async (t) => {
  const { svc } = setup(t);
  const unresolved = await svc.getUnresolvedLinks({ sourceId: 'obsidian-demo' });
  assert.ok(Array.isArray(unresolved.results));
  const orphans = await svc.getOrphanDocuments({ sourceId: 'obsidian-demo' });
  assert.ok(Array.isArray(orphans.results));
});

test('KS8：外部仓库来源不能当 Vault 用', async (t) => {
  const { svc } = setup(t);
  await assert.rejects(() => svc.listDocuments({ sourceId: 'ext-repo' }),
    (e) => e.code === KNOWLEDGE_ERROR.SOURCE_NOT_WRITABLE);
});

test('KS9：项目与跨来源搜索', async (t) => {
  const { svc } = setup(t);
  assert.equal(svc.listProjects().length, 1);
  assert.equal(svc.getProject('proj-a').displayName, '项目A');
  // 服务层要求调用方显式传入已授权来源（fail-closed：未传 = 无授权）
  const r = await svc.searchProjectDocuments({
    projectId: 'proj-a', query: '项目', allowedSourceIds: ['obsidian-demo'],
  });
  assert.equal(r.perSource.length, 1);
  const none = await svc.searchProjectDocuments({ projectId: 'proj-a', query: '项目' });
  assert.equal(none.perSource.length, 0, '未传授权来源时不得搜索任何来源');
  assert.throws(() => svc.getProject('ghost'), (e) => e.code === KNOWLEDGE_ERROR.SOURCE_NOT_FOUND);
});

test('KS10：adapter 缺失时明确报错，不退化到文件系统', async (t) => {
  const { registry } = setup(t);
  const dir = tmpDir(t, 'committee-ks10-');
  const store = openKnowledgeStore({ file: path.join(dir, 'knowledge.db') });
  t.after(() => { try { store.close(); } catch { /* 已关 */ } });
  const svc = createKnowledgeSourceService({
    sourceRegistry: registry, adapter: null, knowledgeStore: store,
  });
  await assert.rejects(() => svc.getDocument({ sourceId: 'obsidian-demo', path: '欢迎.md' }),
    (e) => e.code === KNOWLEDGE_ERROR.CLI_FAILURE);
  assert.deepEqual(await svc.listVaults(), { available: false, vaults: [] });
});

// ===========================================================================
// 写入与提案
// ===========================================================================

test('PW1：在 Draft 根创建文档成功并校验 Hash', async (t) => {
  const { svc, vault } = setup(t);
  const r = await svc.createDocument({
    sourceId: 'obsidian-demo', path: '98-Agent-Drafts/new.md', content: '# 新草稿\n内容',
  });
  assert.equal(r.created, true);
  assert.equal(r.verified, true);
  assert.ok(vault.files.get('98-Agent-Drafts/new.md').includes('内容'));
});

test('PW2：在 Managed 根创建文档成功', async (t) => {
  const { svc } = setup(t);
  const r = await svc.createDocument({
    sourceId: 'obsidian-demo', path: '06-Logs/Agent-Reports/r1.md', content: '报告',
  });
  assert.equal(r.created, true);
});

test('PW3：白名单外的路径被拒绝（含前缀伪装）', async (t) => {
  const { svc } = setup(t);
  for (const p of [
    '03-Projects/x.md', '欢迎.md', '98-Agent-Drafts-evil/x.md', '06-Logs/x.md',
  ]) {
    await assert.rejects(() => svc.createDocument({
      sourceId: 'obsidian-demo', path: p, content: 'x',
    }), (e) => e.code === KNOWLEDGE_ERROR.SOURCE_PATH_NOT_ALLOWED, `${p} 应被拒绝`);
  }
});

test('PW4：只读来源拒绝写入', async (t) => {
  const { svc } = setup(t, { accessMode: ACCESS_MODE.READ_ONLY });
  await assert.rejects(() => svc.createDocument({
    sourceId: 'obsidian-demo', path: '98-Agent-Drafts/x.md', content: 'x',
  }), (e) => e.code === KNOWLEDGE_ERROR.SOURCE_WRITE_DENIED);
  await assert.rejects(() => svc.appendDocument({
    sourceId: 'obsidian-demo', path: '06-Logs/Agent-Reports/log.md', content: 'x',
  }), (e) => e.code === KNOWLEDGE_ERROR.SOURCE_WRITE_DENIED);
});

test('PW5：创建已存在文件被拒绝（不覆盖）', async (t) => {
  const { svc } = setup(t);
  await assert.rejects(() => svc.createDocument({
    sourceId: 'obsidian-demo', path: '98-Agent-Drafts/existing.md', content: 'x',
  }), /已存在/);
});

test('PW6：追加只允许 Managed 根（Draft 根只开放创建）', async (t) => {
  const { svc } = setup(t);
  const r1 = await svc.appendDocument({
    sourceId: 'obsidian-demo', path: '06-Logs/Agent-Reports/log.md', content: '- 一行',
  });
  assert.equal(r1.verified, true);
  // 规范 10.2：Draft 根用于「创建草稿」，追加属于 Agent Managed 能力。
  await assert.rejects(() => svc.appendDocument({
    sourceId: 'obsidian-demo', path: '98-Agent-Drafts/existing.md', content: '- 草稿行',
  }), (e) => e.code === KNOWLEDGE_ERROR.SOURCE_PATH_NOT_ALLOWED);
});

test('PW7：追加到不存在文件被拒绝', async (t) => {
  const { svc } = setup(t);
  await assert.rejects(() => svc.appendDocument({
    sourceId: 'obsidian-demo', path: '06-Logs/Agent-Reports/none.md', content: 'x',
  }), /不存在/);
});

test('PW8：超限内容被拒绝（不截断、不分块）', async (t) => {
  const { svc, vault } = setup(t);
  const big = 'x'.repeat(MAX_OBSIDIAN_CLI_WRITE_BYTES + 1);
  await assert.rejects(() => svc.createDocument({
    sourceId: 'obsidian-demo', path: '98-Agent-Drafts/big.md', content: big,
  }), (e) => e.code === KNOWLEDGE_ERROR.CONTENT_TOO_LARGE);
  assert.equal(vault.files.has('98-Agent-Drafts/big.md'), false, '拒绝后不得留下文件');
});

test('PW9：提案绑定当前内容 Hash', async (t) => {
  const { svc, adapter } = setup(t);
  const before = await adapter.readDocument({ vault: 'Demo Vault', path: '03-Projects/项目A.md' });
  const p = await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: '新内容', reason: '更新',
    actorRef: 'principal:p1',
  });
  assert.equal(p.status, 'pending');
  assert.equal(p.baseContentHash, before.contentHash);
  assert.equal(p.proposedContentHash, adapter.sha256('新内容'));
});

test('PW10：未批准提案不能应用', async (t) => {
  const { svc } = setup(t);
  const p = await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: 'x', actorRef: 'principal:p1',
  });
  await assert.rejects(() => svc.applyProposal({ proposalId: p.proposalId }),
    (e) => e.code === KNOWLEDGE_ERROR.PROPOSAL_NOT_APPROVED);
});

test('PW11：批准后应用成功并再次校验 Hash', async (t) => {
  const { svc, vault, adapter } = setup(t);
  const content = '---\ntags: project\n---\n# 项目A\n更新后的正文\n第二行';
  const p = await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content, actorRef: 'principal:p1',
  });
  svc.approveProposal({ proposalId: p.proposalId, approvedBy: 'principal:root' });
  const r = await svc.applyProposal({ proposalId: p.proposalId });
  assert.equal(r.applied, true);
  assert.equal(r.verified, true);
  assert.equal(r.afterHash, adapter.sha256(content));
  assert.equal(vault.files.get('03-Projects/项目A.md'), content);
});

test('PW12：外部修改导致 CAS 冲突，提案转 stale，原文不被覆盖', async (t) => {
  const { svc, vault } = setup(t);
  const p = await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: '提案内容', actorRef: 'principal:p1',
  });
  svc.approveProposal({ proposalId: p.proposalId, approvedBy: 'principal:root' });

  // 模拟用户在 Obsidian 里改了这篇笔记
  vault.files.set('03-Projects/项目A.md', '用户的新版本');

  await assert.rejects(() => svc.applyProposal({ proposalId: p.proposalId }),
    (e) => e.code === KNOWLEDGE_ERROR.SOURCE_VERSION_CONFLICT);
  assert.equal(vault.files.get('03-Projects/项目A.md'), '用户的新版本', '绝不能覆盖用户改动');
  assert.equal(svc.getProposal(p.proposalId).status, 'stale');
});

test('PW13：已应用提案不能重复应用', async (t) => {
  const { svc } = setup(t);
  const p = await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: 'x', actorRef: 'principal:p1',
  });
  svc.approveProposal({ proposalId: p.proposalId, approvedBy: 'root' });
  await svc.applyProposal({ proposalId: p.proposalId });
  await assert.rejects(() => svc.applyProposal({ proposalId: p.proposalId }),
    (e) => e.code === KNOWLEDGE_ERROR.PROPOSAL_ALREADY_APPLIED);
});

test('PW14：重复批准被拒绝', async (t) => {
  const { svc } = setup(t);
  const p = await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: 'x', actorRef: 'principal:p1',
  });
  svc.approveProposal({ proposalId: p.proposalId, approvedBy: 'root' });
  assert.throws(() => svc.approveProposal({ proposalId: p.proposalId, approvedBy: 'root' }),
    (e) => e.code === KNOWLEDGE_ERROR.PROPOSAL_NOT_APPROVED);
});

test('PW15：不存在的提案被拒绝', async (t) => {
  const { svc } = setup(t);
  assert.throws(() => svc.getProposal('ghost'),
    (e) => e.code === KNOWLEDGE_ERROR.PROPOSAL_NOT_FOUND);
  await assert.rejects(() => svc.applyProposal({ proposalId: 'ghost' }),
    (e) => e.code === KNOWLEDGE_ERROR.PROPOSAL_NOT_FOUND);
});

test('PW16：提案列表可按状态与来源过滤；只读来源不能提案', async (t) => {
  const { svc } = setup(t);
  await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: 'a', actorRef: 'p1',
  });
  const p2 = await svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '欢迎.md', content: 'b', actorRef: 'p1',
  });
  svc.approveProposal({ proposalId: p2.proposalId, approvedBy: 'root' });

  assert.equal(svc.listProposals({ status: 'pending' }).length, 1);
  assert.equal(svc.listProposals({ status: 'approved' }).length, 1);
  assert.equal(svc.listProposals({ sourceId: 'obsidian-demo' }).length, 2);
  assert.throws(() => svc.listProposals({ status: 'bogus' }),
    (e) => e.code === KNOWLEDGE_ERROR.INVALID_INPUT);
});

test('PW17：只读来源不能提案', async (t) => {
  const { svc } = setup(t, { accessMode: ACCESS_MODE.READ_ONLY });
  await assert.rejects(() => svc.proposeDocumentUpdate({
    sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: 'x', actorRef: 'p1',
  }), (e) => e.code === KNOWLEDGE_ERROR.SOURCE_WRITE_DENIED);
});

test('PW18：写入后内容含反斜杠保真', async (t) => {
  const { svc, vault } = setup(t);
  const content = '路径 C:\\temp\\x 与 "引号"';
  const r = await svc.createDocument({
    sourceId: 'obsidian-demo', path: '98-Agent-Drafts/backslash.md', content,
  });
  assert.equal(r.verified, true);
  assert.equal(vault.files.get('98-Agent-Drafts/backslash.md'), content);
});

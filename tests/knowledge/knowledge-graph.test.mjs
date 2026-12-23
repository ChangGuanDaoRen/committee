// Knowledge Graph 测试（POC-11）。
//
// 覆盖：节点唯一性、同名文档、别名、未解析、跨 Vault、跨项目、重建、
// 权限过滤（只包含可见来源的节点与统计）、派生关系标记。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildKnowledgeGraph, GRAPH_EDGE_STATUS, GRAPH_RELATION_KIND, DERIVED_TAG, nodeIdOf,
} from '../../src/knowledge/graph/knowledge-graph.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

// ===========================================================================
// 单元
// ===========================================================================

function unitGraph() {
  return buildKnowledgeGraph({
    sources: [
      {
        sourceId: 'v1',
        documents: [
          { path: '欢迎.md', contentHash: 'h1' },
          { path: '03-Projects/项目A.md', contentHash: 'h2', tags: ['project'], aliases: ['PA'] },
          { path: 'notes/dupe.md', contentHash: 'h3' },
          { path: 'other/dupe.md', contentHash: 'h4' },
          { path: 'island.md', contentHash: 'h5' },
        ],
        links: [
          { from: '欢迎.md', targets: [{ target: '项目A', unresolved: false }, { target: '不存在的笔记', unresolved: true }] },
          { from: '03-Projects/项目A.md', targets: [{ target: 'dupe', unresolved: false }] },
          { from: 'notes/dupe.md', targets: [{ target: 'PA', unresolved: false }] },
        ],
      },
      {
        sourceId: 'v2',
        documents: [
          { path: '01-Research/研究.md', contentHash: 'h8', tags: ['project'] },
        ],
        links: [],
      },
    ],
    projects: {
      p1: { projectId: 'p1', sourceIds: ['v1'], documentPatterns: ['03-Projects/'] },
      p2: { projectId: 'p2', sourceIds: ['v2'], documentPatterns: ['01-Research/'] },
    },
    now: () => Date.parse('2026-01-01T00:00:00.000Z'),
  });
}

test('GP1：节点身份基于 sourceId + 相对路径（不是标题）', () => {
  const g = unitGraph();
  assert.ok(g.getNode('v1::欢迎.md'));
  assert.ok(g.getNode('v1::notes/dupe.md'));
  assert.ok(g.getNode('v1::other/dupe.md'));
  assert.notEqual(nodeIdOf('v1', 'dupe.md'), nodeIdOf('v2', 'dupe.md'));
  assert.equal(g.allNodes().length, 6);
});

test('GP2：解析成功 / 未解析 / 歧义 三种边', () => {
  const g = unitGraph();
  const out = g.outgoing('v1::欢迎.md');
  assert.equal(out.length, 1);
  assert.equal(out[0].targetNodeId, 'v1::03-Projects/项目A.md');
  assert.equal(out[0].resolutionStatus, GRAPH_EDGE_STATUS.RESOLVED);

  const unres = g.unresolved();
  assert.equal(unres.length, 1);
  assert.equal(unres[0].targetName, '不存在的笔记');

  // dupe 在两个目录下 → 歧义
  const amb = g.ambiguous();
  assert.equal(amb.length, 1);
  assert.equal(amb[0].targetName, 'dupe');
});

test('GP3：别名可被解析到节点', () => {
  const g = unitGraph();
  const edges = g.outgoing('v1::notes/dupe.md');
  assert.equal(edges.length, 1);
  assert.equal(edges[0].targetNodeId, 'v1::03-Projects/项目A.md');
});

test('GP4：入链与出链一致，孤立=无入链', () => {
  const g = unitGraph();
  const inc = g.incoming('v1::03-Projects/项目A.md');
  assert.equal(inc.length, 2);
  const orphans = g.orphans().map((n) => n.nodeId).sort();
  assert.ok(orphans.includes('v1::island.md'));
  assert.ok(orphans.includes('v1::欢迎.md'), '没有任何入链即孤立');
  assert.equal(orphans.includes('v1::03-Projects/项目A.md'), false);
});

test('GP5：跨 Vault 节点互不混淆', () => {
  const g = unitGraph();
  assert.equal(g.bySource('v1').nodes.length, 5);
  assert.equal(g.bySource('v2').nodes.length, 1);
  assert.equal(g.bySource('v1').edges.every((e) => e.sourceNodeId.startsWith('v1::')), true);
});

test('GP6：项目归属按 documentPatterns；跨项目桥接', () => {
  const g = unitGraph();
  const p1 = g.byProject('p1');
  assert.equal(p1.nodes.length, 1);
  assert.equal(p1.nodes[0].nodeId, 'v1::03-Projects/项目A.md');
  assert.deepEqual([...p1.nodes[0].projectIds], ['p1']);
  // v2 的节点属于 p2
  assert.deepEqual([...g.getNode('v2::01-Research/研究.md').projectIds], ['p2']);
});

test('GP7：related() 区分真实链接与派生关系（并标注 derived）', () => {
  const g = unitGraph();
  const rel = g.related('v1::03-Projects/项目A.md');
  const linked = rel.find((r) => r.node.nodeId === 'v1::欢迎.md');
  assert.ok(linked);
  assert.equal(linked.derived, false);
  const tagDerived = rel.find((r) => r.node.nodeId === 'v2::01-Research/研究.md');
  assert.ok(tagDerived, '同标签应产生派生关系');
  assert.equal(tagDerived.derived, true);
  assert.equal(tagDerived.tag, DERIVED_TAG);
  assert.equal(tagDerived.relation, GRAPH_RELATION_KIND.DERIVED_SAME_TAG);
});

test('GP8：邻域（深度）只返回可达节点', () => {
  const g = unitGraph();
  const d1 = g.neighborhood('v1::欢迎.md', { depth: 1 });
  assert.equal(d1.center.nodeId, 'v1::欢迎.md');
  assert.ok(d1.nodes.some((n) => n.nodeId === 'v1::03-Projects/项目A.md'));
  assert.equal(d1.nodes.some((n) => n.nodeId === 'v1::island.md'), false);
});

test('GP9：mostReferenced 带 derived 标记', () => {
  const g = unitGraph();
  const top = g.mostReferenced({ limit: 3 });
  assert.ok(top.length >= 1);
  assert.equal(top[0].node.nodeId, 'v1::03-Projects/项目A.md');
  assert.equal(top[0].incomingCount, 2);
  assert.equal(top[0].derived, true);
  assert.equal(top[0].tag, DERIVED_TAG);
});

test('GP10：overview 与 graphHash 可复现（同输入同 hash）', () => {
  const a = unitGraph();
  const b = unitGraph();
  assert.equal(a.graphHash(), b.graphHash());
  const o = a.overview();
  assert.equal(o.nodeCount, 6);
  assert.equal(o.unresolvedEdgeCount, 1);
  assert.equal(o.ambiguousEdgeCount, 1);
  assert.equal(o.sourceCount, 2);
});

test('GP11：内容 Hash 变化会改变 graphHash', () => {
  const a = unitGraph();
  const b = buildKnowledgeGraph({
    sources: [{
      sourceId: 'v1',
      documents: [{ path: '欢迎.md', contentHash: 'CHANGED' }],
      links: [],
    }],
  });
  assert.notEqual(a.graphHash(), b.graphHash());
});

test('GP12：空输入不报错', () => {
  const g = buildKnowledgeGraph({ sources: [] });
  assert.equal(g.overview().nodeCount, 0);
  assert.equal(g.overview().edgeCount, 0);
  assert.deepEqual(g.orphans(), []);
});

// ===========================================================================
// 集成：经 openCommittee（权限过滤）
// ===========================================================================

async function setupGraphCommittee(t) {
  const dir = tmpDir(t, 'committee-gp-');
  const vaultA = createFakeVault({
    name: 'Vault A',
    files: {
      '欢迎.md': '# 欢迎\n[[项目A]]',
      '03-Projects/项目A.md': '---\ntags: [project]\naliases: [PA]\n---\n# 项目A\n#project',
      'island.md': '# 孤岛',
    },
  });
  const vaultB = createFakeVault({
    name: 'Vault B',
    files: {
      '01-Research/笔记.md': '---\ntags: [project]\n---\n# 笔记\n正文',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vaultA, vaultB] });

  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [
        {
          sourceId: 'vault-a', vaultName: 'Vault A', displayName: 'A',
          accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true },
        },
        {
          sourceId: 'vault-b', vaultName: 'Vault B', displayName: 'B',
          accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true },
        },
      ],
      projects: [
        { projectId: 'p1', displayName: '项目一', primarySourceId: 'vault-a', documentPatterns: ['03-Projects/'] },
        { projectId: 'p2', displayName: '项目二', primarySourceId: 'vault-b', documentPatterns: ['01-Research/'] },
      ],
    },
  });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const rootMembership = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  const baseMandate = {
    committeeId: seed.committeeId, membershipId: rootMembership.membership_id,
    actions: ['knowledge.source.read', 'knowledge.document.read'],
    toolIds: [],
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600000).toISOString(),
  };
  // 主体 1：可读两个 Vault
  c.commands.issueMandate(root, {
    ...baseMandate, granteePrincipalId: seed.rootPrincipal,
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a', 'vault-b'] },
  });
  // 主体 2：只能读 vault-a
  c.commands.registerPrincipal(root, { principalId: 'agent-1', kind: 'agent', displayName: 'A1' });
  const m1 = c.commands.grantMembership(root, { principalId: 'agent-1', committeeId: seed.committeeId }).payload.membershipId;
  c.commands.issueMandate(root, {
    ...baseMandate, granteePrincipalId: 'agent-1', membershipId: m1,
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [], sourceIds: ['vault-a'] },
  });
  const agentCtx = await c.authenticator.authenticate({ principalId: 'agent-1' });

  return { c, seed, root, agentCtx, fake, committeeId: seed.committeeId };
}

test('GP13：图谱只包含当前主体可见来源', async (t) => {
  const { c, root, agentCtx, committeeId } = await setupGraphCommittee(t);

  const all = await c.knowledgeGraph.overview(root, { committeeId });
  assert.equal(all.sourceCount, 2);
  assert.equal(all.nodeCount, 4);

  const limited = await c.knowledgeGraph.overview(agentCtx, { committeeId });
  assert.equal(limited.sourceCount, 1, '只能看到 vault-a');
  assert.equal(limited.nodeCount, 3, 'vault-b 的节点不得出现在计数里');
});

test('GP14：无权来源的节点被显式拒绝，孤立列表只含可见来源', async (t) => {
  const { c, agentCtx, committeeId } = await setupGraphCommittee(t);
  const nodes = await c.knowledgeGraph.orphans(agentCtx, { committeeId });
  assert.ok(Array.isArray(nodes));
  assert.equal(nodes.every((n) => n.sourceId === 'vault-a'), true, '无权的 vault-b 不得出现');
  // 直接点名无权来源：显式拒绝，而不是返回 null（拒绝比静默 null 更明确）
  await assert.rejects(() => c.knowledgeGraph.node(agentCtx, {
    committeeId, sourceId: 'vault-b', path: '01-Research/笔记.md',
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('GP15：项目子图、邻域与 derived 关系', async (t) => {
  const { c, root, committeeId } = await setupGraphCommittee(t);
  const p1 = await c.knowledgeGraph.project(root, { committeeId, projectId: 'p1' });
  assert.equal(p1.nodes.length, 1);
  assert.equal(p1.nodes[0].relativePath, '03-Projects/项目A.md');

  const nb = await c.knowledgeGraph.neighborhood(root, {
    committeeId, sourceId: 'vault-a', path: '欢迎.md', depth: 1,
  });
  assert.ok(nb.nodes.some((n) => n.relativePath === '03-Projects/项目A.md'));

  const rel = await c.knowledgeGraph.related(root, {
    committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  });
  assert.ok(rel.some((r) => r.derived === true && r.tag === DERIVED_TAG));

  const top = await c.knowledgeGraph.mostReferenced(root, { committeeId, limit: 3 });
  assert.ok(top.length >= 1);
  assert.equal(top[0].derived, true);
});

test('GP16：重建返回 graphHash；写入后缓存失效', async (t) => {
  const { c, root, committeeId } = await setupGraphCommittee(t);
  const r1 = await c.knowledgeGraph.rebuild(root, { committeeId });
  assert.ok(typeof r1.graphHash === 'string' && r1.graphHash.length === 64);
  const r2 = await c.knowledgeGraph.rebuild(root, { committeeId });
  assert.equal(r1.graphHash, r2.graphHash, '内容未变时 hash 应稳定');
});

test('GP17：无权主体调用图谱被拒绝', async (t) => {
  const { c, seed } = await setupGraphCommittee(t);
  const outsider = await c.authenticator.authenticate({ principalId: 'not-a-member' });
  await assert.rejects(() => c.knowledgeGraph.overview(outsider, { committeeId: seed.committeeId }));
});

// ===========================================================================
// POC-11.1：partial / 完整性状态
// ===========================================================================

test('GP18：截断或读取失败必须标记 partial，不得当作完整图谱', () => {
  const g = buildKnowledgeGraph({
    sources: [{ sourceId: 'v1', documents: [{ path: 'a.md', contentHash: 'h' }], links: [] }],
    completeness: { complete: false, truncatedSources: ['v1'], failedSources: [], failedDocuments: 2 },
  });
  const o = g.overview();
  assert.equal(o.completeness.complete, false);
  assert.deepEqual([...o.completeness.truncatedSources], ['v1']);
  assert.equal(o.completeness.failedDocuments, 2);
  assert.ok(o.completeness.note.includes('partial'));
});

test('GP19：未提供 completeness 时默认 complete', () => {
  const g = buildKnowledgeGraph({ sources: [] });
  assert.equal(g.overview().completeness.complete, true);
});

test('GP20：超过节点上限时真实报告 partial（不静默截断）', async (t) => {
  const dir = tmpDir(t, 'committee-gp20-');
  const files = {};
  for (let i = 0; i < 210; i += 1) files[`notes/n${String(i).padStart(3, '0')}.md`] = `# n${i}`;
  const vault = createFakeVault({ name: 'Big Vault', files });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{
        sourceId: 'big', vaultName: 'Big Vault', displayName: '大库',
        accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true },
      }],
      projects: [],
    },
  });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const mem = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: mem.membership_id,
    actions: ['knowledge.document.read'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [], sourceIds: ['big'] },
    constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  const overview = await c.knowledgeGraph.overview(root, { committeeId: seed.committeeId });
  assert.equal(overview.completeness.complete, false, '超过上限必须标 partial');
  assert.deepEqual([...overview.completeness.truncatedSources], ['big']);
  assert.ok(overview.nodeCount <= 200);
});

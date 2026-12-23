// Knowledge Graph（POC-11）。
//
// 定位：把 Obsidian CLI 已经给出的链接/反向链接/未解析/孤立结果，
// 组装成**可重建的轻量元数据图**，用于查询「谁连着谁」。
//
// 不做的事：
//   - 不重新实现 Obsidian 的链接解析引擎（用 CLI 的结果为准）
//   - 不持久化 Vault 正文（节点只存路径、标题、标签、Hash）
//   - 不因为图谱里有边就认定「事实关系」（派生关系必须标注 derived）
//
// 身份：节点 ID = `sourceId::relativePath`。
// 为什么不用标题：不同 Vault / 不同目录可能同名，标题不是唯一标识。

import crypto from 'node:crypto';

export const GRAPH_EDGE_STATUS = Object.freeze({
  RESOLVED: 'resolved',
  UNRESOLVED: 'unresolved',
  AMBIGUOUS: 'ambiguous',
});

export const GRAPH_RELATION_KIND = Object.freeze({
  LINK: 'wikilink',
  DERIVED_SAME_PROJECT: 'derived_same_project',
  DERIVED_SAME_TAG: 'derived_same_tag',
});

/** 派生关系：不是 Obsidian 解析出的事实，只是算法推断。 */
export const DERIVED_TAG = 'derived_relationship';

export function nodeIdOf(sourceId, relativePath) {
  return `${sourceId}::${relativePath}`;
}

function basenameOf(p) {
  const s = String(p ?? '');
  return s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
}

function stripExt(name) {
  return name.endsWith('.md') ? name.slice(0, -3) : name;
}

/**
 * 构建图谱。
 *
 * @param {object} input
 * @param {Array<{sourceId: string, vaultName?: string, documents: Array<{path: string, title?: string, tags?: string[], aliases?: string[], contentHash?: string, modifiedAt?: string}>, links: Array<{from: string, targets: Array<{target: string, unresolved?: boolean}>}>}>} input.sources
 * @param {Record<string, {projectId: string, sourceIds?: string[], documentPatterns?: string[]}>} [input.projects]
 * @param {function} [input.now]
 */
export function buildKnowledgeGraph({
  sources = [], projects = {}, completeness = null, now = () => Date.now(),
} = {}) {
  const nodes = new Map();
  const edges = [];
  const unresolvedByNode = new Map();

  for (const source of sources) {
    const { sourceId } = source;
    const docs = source.documents ?? [];
    // 先建节点
    for (const doc of docs) {
      const id = nodeIdOf(sourceId, doc.path);
      nodes.set(id, Object.freeze({
        nodeId: id,
        sourceId,
        relativePath: doc.path,
        title: doc.title ?? stripExt(basenameOf(doc.path)),
        aliases: Object.freeze([...(doc.aliases ?? [])]),
        tags: Object.freeze([...(doc.tags ?? [])]),
        contentHash: doc.contentHash ?? null,
        modifiedAt: doc.modifiedAt ?? null,
        projectIds: Object.freeze(projectIdsFor(doc.path, sourceId, projects)),
      }));
    }

    // 名称解析表：title（不带扩展名）→ nodeId 列表（可能多个 → 歧义）
    const byName = new Map();
    for (const doc of docs) {
      const name = stripExt(basenameOf(doc.path));
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(nodeIdOf(sourceId, doc.path));
      for (const alias of (doc.aliases ?? [])) {
        if (!byName.has(alias)) byName.set(alias, []);
        if (!byName.get(alias).includes(nodeIdOf(sourceId, doc.path))) {
          byName.get(alias).push(nodeIdOf(sourceId, doc.path));
        }
      }
    }

    for (const link of (source.links ?? [])) {
      const fromId = nodeIdOf(sourceId, link.from);
      if (!nodes.has(fromId)) continue;
      const sourceHash = nodes.get(fromId).contentHash;
      for (const target of (link.targets ?? [])) {
        const rawTarget = stripExt(String(target.target ?? '').replace(/^\/+/, ''));
        const targetName = basenameOf(rawTarget);
        const candidates = target.unresolved ? [] : (byName.get(targetName) ?? []);
        let status;
        let targetNodeId = null;
        if (candidates.length === 1) {
          status = GRAPH_EDGE_STATUS.RESOLVED;
          [targetNodeId] = candidates;
        } else if (candidates.length > 1) {
          status = GRAPH_EDGE_STATUS.AMBIGUOUS;
        } else {
          status = GRAPH_EDGE_STATUS.UNRESOLVED;
        }
        const edge = Object.freeze({
          edgeId: `e-${sha256(`${fromId}->${targetName}`).slice(0, 16)}`,
          sourceNodeId: fromId,
          targetNodeId,
          targetName,
          linkType: GRAPH_RELATION_KIND.LINK,
          resolutionStatus: status,
          sourceHash,
          resolvedAt: new Date(now()).toISOString(),
        });
        edges.push(edge);
        if (status !== GRAPH_EDGE_STATUS.RESOLVED) {
          if (!unresolvedByNode.has(fromId)) unresolvedByNode.set(fromId, []);
          unresolvedByNode.get(fromId).push(edge);
        }
      }
    }
  }

  const builtAtMs = now();

  // ---- 查询 ----

  function visibleNodes() { return [...nodes.values()]; }

  /** 出链（解析成功的）。 */
  function outgoing(nodeId) {
    return edges.filter((e) => e.sourceNodeId === nodeId && e.resolutionStatus === GRAPH_EDGE_STATUS.RESOLVED);
  }

  /** 入链（解析成功的）。 */
  function incoming(nodeId) {
    return edges.filter((e) => e.targetNodeId === nodeId && e.resolutionStatus === GRAPH_EDGE_STATUS.RESOLVED);
  }

  function resolveNeighbor(edge, fromId) {
    const otherId = edge.sourceNodeId === fromId ? edge.targetNodeId : edge.sourceNodeId;
    return otherId ? nodes.get(otherId) ?? null : null;
  }

  /** 邻域（BFS，深度受限）。 */
  function neighborhood(nodeId, { depth = 1 } = {}) {
    if (!nodes.has(nodeId)) return { center: null, nodes: [], edges: [] };
    const maxDepth = Math.max(1, Math.min(4, Number(depth) || 1));
    const seen = new Set([nodeId]);
    const collectedEdges = new Map();
    let frontier = [nodeId];
    for (let d = 0; d < maxDepth; d += 1) {
      const next = [];
      for (const id of frontier) {
        for (const e of outgoing(id)) {
          collectedEdges.set(e.edgeId, e);
          if (e.targetNodeId && !seen.has(e.targetNodeId)) {
            seen.add(e.targetNodeId); next.push(e.targetNodeId);
          }
        }
        for (const e of incoming(id)) {
          collectedEdges.set(e.edgeId, e);
          if (!seen.has(e.sourceNodeId)) {
            seen.add(e.sourceNodeId); next.push(e.sourceNodeId);
          }
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
    return {
      center: nodes.get(nodeId),
      nodes: [...seen].map((id) => nodes.get(id)).filter(Boolean),
      edges: [...collectedEdges.values()],
    };
  }

  /** 某节点的「相关」节点（出链 + 入链 + 同项目/同标签派生）。 */
  function related(nodeId, { includeDerived = true } = {}) {
    const self = nodes.get(nodeId);
    if (!self) return [];
    const out = new Map();
    for (const e of outgoing(nodeId)) {
      const n = nodes.get(e.targetNodeId);
      if (n) out.set(n.nodeId, { node: n, relation: 'outgoing', derived: false });
    }
    for (const e of incoming(nodeId)) {
      const n = nodes.get(e.sourceNodeId);
      if (n && !out.has(n.nodeId)) out.set(n.nodeId, { node: n, relation: 'incoming', derived: false });
    }
    if (includeDerived) {
      for (const n of nodes.values()) {
        if (n.nodeId === nodeId || out.has(n.nodeId)) continue;
        const sharedProjects = n.projectIds.filter((p) => self.projectIds.includes(p));
        if (sharedProjects.length > 0) {
          out.set(n.nodeId, {
            node: n, relation: GRAPH_RELATION_KIND.DERIVED_SAME_PROJECT,
            derived: true, tag: DERIVED_TAG, sharedProjects,
          });
          continue;
        }
        const sharedTags = n.tags.filter((t) => self.tags.includes(t));
        if (sharedTags.length > 0) {
          out.set(n.nodeId, {
            node: n, relation: GRAPH_RELATION_KIND.DERIVED_SAME_TAG,
            derived: true, tag: DERIVED_TAG, sharedTags,
          });
        }
      }
    }
    return [...out.values()];
  }

  function orphans() {
    return visibleNodes().filter((n) => incoming(n.nodeId).length === 0);
  }

  function unresolved() {
    return edges.filter((e) => e.resolutionStatus === GRAPH_EDGE_STATUS.UNRESOLVED);
  }

  function ambiguous() {
    return edges.filter((e) => e.resolutionStatus === GRAPH_EDGE_STATUS.AMBIGUOUS);
  }

  function byProject(projectId) {
    const ids = new Set(visibleNodes().filter((n) => n.projectIds.includes(projectId))
      .map((n) => n.nodeId));
    return {
      projectId,
      nodes: [...ids].map((id) => nodes.get(id)),
      edges: edges.filter((e) => ids.has(e.sourceNodeId) && e.targetNodeId && ids.has(e.targetNodeId)),
    };
  }

  function bySource(sourceId) {
    return {
      sourceId,
      nodes: visibleNodes().filter((n) => n.sourceId === sourceId),
      edges: edges.filter((e) => nodes.get(e.sourceNodeId)?.sourceId === sourceId),
    };
  }

  /** 跨项目关联：同时属于多个项目的节点，以及项目之间的边。 */
  function crossProject() {
    const multi = visibleNodes().filter((n) => n.projectIds.length > 1);
    const bridges = edges.filter((e) => {
      if (!e.targetNodeId) return false;
      const a = nodes.get(e.sourceNodeId);
      const b = nodes.get(e.targetNodeId);
      if (!a || !b) return false;
      return a.projectIds.length > 0 && b.projectIds.length > 0
        && !a.projectIds.some((p) => b.projectIds.includes(p));
    });
    return { multiProjectNodes: multi, crossProjectEdges: bridges };
  }

  /** 被引用最多的节点（派生分析，带 derived 标记）。 */
  function mostReferenced({ limit = 10 } = {}) {
    const counts = new Map();
    for (const e of edges) {
      if (e.resolutionStatus !== GRAPH_EDGE_STATUS.RESOLVED) continue;
      counts.set(e.targetNodeId, (counts.get(e.targetNodeId) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([id, count]) => ({ node: nodes.get(id), incomingCount: count, derived: true, tag: DERIVED_TAG }));
  }

  /** 概览（只基于当前可见子图，不泄漏全库数量）。 */
  /** 完整性状态：默认 complete；调用方截断/失败时必须显式标 partial。 */
  function completenessStatus() {
    if (completeness && completeness.complete === false) {
      return Object.freeze({
        complete: false,
        truncatedSources: Object.freeze([...(completeness.truncatedSources ?? [])]),
        failedSources: Object.freeze([...(completeness.failedSources ?? [])]),
        failedDocuments: Number(completeness.failedDocuments ?? 0),
        note: completeness.note ?? 'partial：结果被截断或有来源/文档读取失败',
      });
    }
    return Object.freeze({ complete: true, truncatedSources: [], failedSources: [], failedDocuments: 0, note: null });
  }

  function overview() {
    const list = visibleNodes();
    const resolved = edges.filter((e) => e.resolutionStatus === GRAPH_EDGE_STATUS.RESOLVED);
    return {
      builtAt: new Date(builtAtMs).toISOString(),
      completeness: completenessStatus(),
      nodeCount: list.length,
      edgeCount: edges.length,
      resolvedEdgeCount: resolved.length,
      unresolvedEdgeCount: unresolved().length,
      ambiguousEdgeCount: ambiguous().length,
      orphanCount: orphans().length,
      sourceCount: new Set(list.map((n) => n.sourceId)).size,
      projectCount: new Set(list.flatMap((n) => n.projectIds)).size,
    };
  }

  function graphHash() {
    const payload = {
      nodes: visibleNodes().map((n) => [n.nodeId, n.contentHash]).sort(),
      edges: edges.map((e) => [e.edgeId, e.resolutionStatus, e.targetNodeId]).sort(),
    };
    return sha256(JSON.stringify(payload));
  }

  return Object.freeze({
    getNode: (id) => nodes.get(id) ?? null,
    allNodes: visibleNodes,
    allEdges: () => [...edges],
    outgoing,
    incoming,
    neighborhood,
    related,
    orphans,
    unresolved,
    ambiguous,
    byProject,
    bySource,
    crossProject,
    mostReferenced,
    overview,
    completeness: completenessStatus,
    graphHash,
    builtAt: new Date(builtAtMs).toISOString(),
  });
}

function projectIdsFor(relativePath, sourceId, projects) {
  const ids = [];
  for (const [projectId, project] of Object.entries(projects ?? {})) {
    if (Array.isArray(project.sourceIds) && project.sourceIds.length > 0
      && !project.sourceIds.includes(sourceId)) continue;
    const patterns = project.documentPatterns ?? [];
    if (patterns.length === 0) continue;
    if (patterns.some((p) => relativePath.startsWith(p))) ids.push(projectId);
  }
  return ids;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

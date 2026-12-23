// 批量只读查询（POC-11）。
//
// 重要前提：**官方 CLI 没有「一次执行多个命令」的能力**（本机 help 实测）。
// 因此这里的「批量」是调度层把多个独立 CLI 命令编排起来：
//   1. 每条命令仍然单独验证 Vault / 参数
//   2. 每条命令仍然单独过权限（由调用方门面负责）
//   3. 有界并发 + 缓存由 Scheduler 处理
//
// 不合并成一次进程调用，不做「先查全库再过滤」。
// 批量数量有上限，避免一次请求放出几百个 CLI 进程。

export const BATCH_LIMITS = Object.freeze({
  maxDocuments: 20,
  maxPathsPerCall: 20,
});

export const BATCH_ERROR = Object.freeze({
  TOO_MANY: 'KNOWLEDGE_BATCH_TOO_MANY',
  INVALID_INPUT: 'KNOWLEDGE_BATCH_INVALID_INPUT',
});

function batchError(code, message, details = null) {
  const e = new Error(message);
  e.code = code;
  e.details = details;
  return e;
}

/**
 * 获取项目上下文（跨来源的文档 + 搜索 + 元数据）。
 *
 * 入参必须显式给出「已获授权」的 sourceId 列表（由调用方门面先用
 * Knowledge Policy Gate 过滤）。本函数不再做授权判断。
 */
export async function getProjectContext({
  service, project, sourceIds, query = null, limit = BATCH_LIMITS.maxDocuments,
}) {
  if (!project) throw batchError(BATCH_ERROR.INVALID_INPUT, 'project 必填');
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) {
    return {
      projectId: project.projectId,
      sources: [],
      documents: [],
      matches: [],
      note: '没有可访问的来源',
    };
  }
  const cap = Math.min(limit, BATCH_LIMITS.maxDocuments);
  const perSource = [];

  // 逐来源并发（由调度器限流）；每个来源独立 try/catch，失败不拖累其他来源
  const results = await Promise.all(sourceIds.map(async (sourceId) => {
    const entry = { sourceId, documents: [], matches: [], errors: [] };
    try {
      const docs = await service.listDocuments({ sourceId });
      entry.documents = docs.slice(0, cap).map((d) => ({ sourceId, path: d.path }));
    } catch (error) {
      entry.errors.push({ stage: 'list', code: error?.code ?? String(error) });
    }
    if (query) {
      try {
        const r = await service.searchDocuments({ sourceId, query, limit: cap });
        entry.matches = r.results.map((x) => ({ sourceId, path: x.path }));
      } catch (error) {
        entry.errors.push({ stage: 'search', code: error?.code ?? String(error) });
      }
    }
    return entry;
  }));

  perSource.push(...results);
  return {
    projectId: project.projectId,
    displayName: project.displayName ?? project.projectId,
    sources: perSource,
    documents: perSource.flatMap((s) => s.documents).slice(0, cap),
    matches: perSource.flatMap((s) => s.matches).slice(0, cap),
    partialFailures: perSource.flatMap((s) => s.errors.map((e) => ({ sourceId: s.sourceId, ...e }))),
  };
}

/** 批量取文档元数据（属性 + 文件信息 + 大纲）。逐项独立失败。 */
export async function getDocumentsMetadata({ service, sourceId, paths }) {
  if (!sourceId) throw batchError(BATCH_ERROR.INVALID_INPUT, 'sourceId 必填');
  if (!Array.isArray(paths) || paths.length === 0) return { sourceId, documents: [] };
  if (paths.length > BATCH_LIMITS.maxPathsPerCall) {
    throw batchError(
      BATCH_ERROR.TOO_MANY,
      `一次最多 ${BATCH_LIMITS.maxPathsPerCall} 个路径（收到 ${paths.length}）`,
    );
  }

  const results = await Promise.all(paths.map(async (p) => {
    try {
      const doc = await service.getDocument({ sourceId, path: p });
      return {
        sourceId, path: p, ok: true,
        title: doc.title, contentHash: doc.contentHash, bytes: doc.bytes,
        modifiedAt: doc.modifiedAt, properties: doc.properties,
      };
    } catch (error) {
      return { sourceId, path: p, ok: false, code: error?.code ?? String(error) };
    }
  }));
  return { sourceId, documents: results };
}

/** 批量解析链接（出链 + 入链 + 未解析）。逐项独立失败。 */
export async function resolveLinks({ service, sourceId, paths }) {
  if (!sourceId) throw batchError(BATCH_ERROR.INVALID_INPUT, 'sourceId 必填');
  if (!Array.isArray(paths) || paths.length === 0) return { sourceId, results: [] };
  if (paths.length > BATCH_LIMITS.maxPathsPerCall) {
    throw batchError(
      BATCH_ERROR.TOO_MANY,
      `一次最多 ${BATCH_LIMITS.maxPathsPerCall} 个路径（收到 ${paths.length}）`,
    );
  }
  const results = await Promise.all(paths.map(async (p) => {
    const out = { sourceId, path: p, outgoing: [], backlinks: [], ok: true, code: null };
    try {
      const o = await service.getOutgoingLinks({ sourceId, path: p });
      out.outgoing = o.results;
    } catch (error) { out.ok = false; out.code = error?.code ?? String(error); }
    try {
      const b = await service.getBacklinks({ sourceId, path: p });
      out.backlinks = b.results;
    } catch (error) { out.ok = false; out.code = out.code ?? error?.code ?? String(error); }
    return out;
  }));
  return { sourceId, results };
}

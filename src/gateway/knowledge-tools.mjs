// Agent 知识工具（POC-10）。
//
// Agent 不直接调 Obsidian CLI，也不自己拼命令：
// 它只能调用这里登记的工具，工具再把请求交给**受控知识门面**，
// 后者逐层做 Mandate / 资源范围 / 来源能力 / 目录白名单 / CAS 校验。
//
// 风险分级：
//   low    —— 纯读取（搜索、读文档、链接、元数据、来源状态）
//   medium —— 创建工作产物（Agent Draft / Managed 目录追加）与提案
//   high   —— 应用对用户笔记的修改（必须审批 + CAS）
//
// 边界：
// - 不提供删除 / 移动 / 重命名 / 历史恢复 / 插件 / 主题 / eval / 任意 command id。
// - 不接受 ActorContext 作为参数：身份只能来自 Gateway 已经验证的 context。

import { authError, AUTH_ERROR } from '../authorization/errors.mjs';

const TOOL_VERSION = '1.0.0';

/** 所有工具都要求显式委员会，避免跨委员会范围匹配失真。 */
const COMMON_SCHEMA = {
  committeeId: { type: 'string', required: true, maxLength: 120 },
};

const PATH_PATTERN = /^[^\\\u0000]+\.md$/;

/**
 * 注册知识工具。
 *
 * @param {object} deps
 * @param {object} deps.registry 工具注册表
 * @param {object} deps.knowledgeSources 受控知识门面（方法签名 (ctx, input)）
 */
export function registerKnowledgeTools({ registry, knowledgeSources }) {
  const defs = [];

  /** 统一包装：门面缺失即拒绝，不静默降级。 */
  function call(method, ctx, input) {
    const fn = knowledgeSources?.[method];
    if (typeof fn !== 'function') {
      throw authError(
        AUTH_ERROR.UNKNOWN_TOOL,
        `知识来源功能未启用：缺少 ${method}`,
      );
    }
    return fn(ctx, input);
  }

  function register(def) {
    // 顺序很重要：先展开 def，再覆盖 argsSchema / handler。
    // 反过来会让 def.argsSchema 覆盖合并后的 schema，committeeId 变成「未声明参数」。
    const merged = {
      ...def,
      version: TOOL_VERSION,
      resourceTypes: ['committee'],
      argsSchema: { ...COMMON_SCHEMA, ...(def.argsSchema ?? {}) },
      handler: async ({ args, context }) => def.handler(args, context),
    };
    defs.push(registry.register(merged));
  }

  // ---------------- 只读：来源与状态 ----------------

  register({
    toolId: 'knowledge.source.list',
    riskLevel: 'low',
    action: 'knowledge.source.read',
    description: '列出已注册的知识来源（不含本机路径）',
    argsSchema: {},
    handler: async (args, ctx) => call('listSources', ctx, { committeeId: args.committeeId }),
  });

  register({
    toolId: 'knowledge.source.status',
    riskLevel: 'low',
    action: 'knowledge.source.read',
    description: '查询单个来源的 CLI 与 Vault 可用状态',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64, pattern: /^[a-z0-9][a-z0-9_-]{2,63}$/ },
    },
    handler: async (args, ctx) => call('getSourceStatus', ctx, {
      committeeId: args.committeeId, sourceId: args.sourceId,
    }),
  });

  register({
    toolId: 'knowledge.vault.list',
    riskLevel: 'low',
    action: 'knowledge.source.read',
    description: '列出 Obsidian CLI 已知的 Vault 名称（只读，不含路径）',
    argsSchema: {},
    handler: async (args, ctx) => call('listVaults', ctx, { committeeId: args.committeeId }),
  });

  // ---------------- 只读：文档 ----------------

  register({
    toolId: 'knowledge.search',
    riskLevel: 'low',
    action: 'knowledge.document.read',
    description: '在授权来源内搜索文档',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      query: { type: 'string', required: true, maxLength: 200 },
      folder: { type: 'string', required: false, maxLength: 300 },
      limit: { type: 'integer', required: false, min: 1, max: 100 },
    },
    handler: async (args, ctx) => call('searchDocuments', ctx, {
      committeeId: args.committeeId,
      sourceId: args.sourceId,
      query: args.query,
      folder: args.folder ?? null,
      limit: args.limit ?? 30,
    }),
  });

  register({
    toolId: 'knowledge.read',
    riskLevel: 'low',
    action: 'knowledge.document.read',
    description: '读取一个文档（返回正文与内容 Hash）',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      path: { type: 'string', required: true, maxLength: 512, pattern: PATH_PATTERN },
    },
    handler: async (args, ctx) => call('getDocument', ctx, {
      committeeId: args.committeeId, sourceId: args.sourceId, path: args.path,
    }),
  });

  register({
    toolId: 'knowledge.list',
    riskLevel: 'low',
    action: 'knowledge.document.read',
    description: '列出文档路径',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      folder: { type: 'string', required: false, maxLength: 300 },
      ext: { type: 'string', required: false, maxLength: 16 },
    },
    handler: async (args, ctx) => call('listDocuments', ctx, {
      committeeId: args.committeeId,
      sourceId: args.sourceId,
      folder: args.folder ?? null,
      ext: args.ext ?? 'md',
    }),
  });

  // ---------------- 只读：项目 ----------------

  register({
    toolId: 'knowledge.project.list',
    riskLevel: 'low',
    action: 'knowledge.source.read',
    description: '列出项目及其关联来源',
    argsSchema: {},
    handler: async (args, ctx) => call('listProjects', ctx, { committeeId: args.committeeId }),
  });

  register({
    toolId: 'knowledge.project.get',
    riskLevel: 'low',
    action: 'knowledge.source.read',
    description: '查询单个项目',
    argsSchema: {
      projectId: { type: 'string', required: true, maxLength: 64 },
    },
    handler: async (args, ctx) => call('getProject', ctx, {
      committeeId: args.committeeId, projectId: args.projectId,
    }),
  });

  register({
    toolId: 'knowledge.project.search',
    riskLevel: 'low',
    action: 'knowledge.document.read',
    description: '按项目跨来源搜索',
    argsSchema: {
      projectId: { type: 'string', required: true, maxLength: 64 },
      query: { type: 'string', required: true, maxLength: 200 },
    },
    handler: async (args, ctx) => call('searchProjectDocuments', ctx, {
      committeeId: args.committeeId, projectId: args.projectId, query: args.query,
    }),
  });

  // ---------------- 只读：链接关系 ----------------

  register({
    toolId: 'knowledge.links.backlinks',
    riskLevel: 'low',
    action: 'knowledge.document.read',
    description: '查询反向链接',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      path: { type: 'string', required: true, maxLength: 512, pattern: PATH_PATTERN },
    },
    handler: async (args, ctx) => call('getBacklinks', ctx, {
      committeeId: args.committeeId, sourceId: args.sourceId, path: args.path,
    }),
  });

  register({
    toolId: 'knowledge.links.outgoing',
    riskLevel: 'low',
    action: 'knowledge.document.read',
    description: '查询出链（含未解析标记）',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      path: { type: 'string', required: true, maxLength: 512, pattern: PATH_PATTERN },
    },
    handler: async (args, ctx) => call('getOutgoingLinks', ctx, {
      committeeId: args.committeeId, sourceId: args.sourceId, path: args.path,
    }),
  });

  register({
    toolId: 'knowledge.links.unresolved',
    riskLevel: 'low',
    action: 'knowledge.document.read',
    description: '查询全库未解析链接',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
    },
    handler: async (args, ctx) => call('getUnresolvedLinks', ctx, {
      committeeId: args.committeeId, sourceId: args.sourceId,
    }),
  });

  register({
    toolId: 'knowledge.audit.list',
    riskLevel: 'low',
    action: 'knowledge.audit.read',
    description: '列出知识来源修改提案',
    argsSchema: {
      sourceId: { type: 'string', required: false, maxLength: 64 },
      status: { type: 'string', required: false, maxLength: 20 },
      limit: { type: 'integer', required: false, min: 1, max: 100 },
    },
    handler: async (args, ctx) => call('listProposals', ctx, {
      committeeId: args.committeeId,
      sourceId: args.sourceId ?? null,
      status: args.status ?? null,
      limit: args.limit ?? 20,
    }),
  });

  // ---------------- 受控写：工作产物 ----------------

  register({
    toolId: 'knowledge.document.create',
    riskLevel: 'medium',
    action: 'knowledge.document.create',
    description: '在白名单目录创建文档（不覆盖已有文件）',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      path: { type: 'string', required: true, maxLength: 512, pattern: PATH_PATTERN },
      content: { type: 'string', required: true, maxLength: 8000 },
    },
    handler: async (args, ctx) => call('createDocument', ctx, {
      committeeId: args.committeeId,
      sourceId: args.sourceId,
      path: args.path,
      content: args.content,
    }),
  });

  register({
    toolId: 'knowledge.document.append',
    riskLevel: 'medium',
    action: 'knowledge.document.append',
    description: '向 Agent 管理目录追加内容',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      path: { type: 'string', required: true, maxLength: 512, pattern: PATH_PATTERN },
      content: { type: 'string', required: true, maxLength: 8000 },
    },
    handler: async (args, ctx) => call('appendDocument', ctx, {
      committeeId: args.committeeId,
      sourceId: args.sourceId,
      path: args.path,
      content: args.content,
    }),
  });

  register({
    toolId: 'knowledge.document.propose_update',
    riskLevel: 'medium',
    action: 'knowledge.change.propose',
    description: '对已有文档提交修改提案（绑定当前内容 Hash）',
    argsSchema: {
      sourceId: { type: 'string', required: true, maxLength: 64 },
      path: { type: 'string', required: true, maxLength: 512, pattern: PATH_PATTERN },
      content: { type: 'string', required: true, maxLength: 8000 },
      reason: { type: 'string', required: false, maxLength: 500 },
    },
    handler: async (args, ctx) => call('proposeDocumentUpdate', ctx, {
      committeeId: args.committeeId,
      sourceId: args.sourceId,
      path: args.path,
      content: args.content,
      reason: args.reason ?? '',
      actorRef: `principal:${ctx.principalId}`,
    }),
  });

  register({
    toolId: 'knowledge.document.apply_update',
    riskLevel: 'high',
    action: 'knowledge.change.apply',
    description: '应用已批准的修改提案（重新校验 Hash，不符则拒绝）',
    argsSchema: {
      proposalId: { type: 'string', required: true, maxLength: 80 },
    },
    handler: async (args, ctx) => call('applyProposal', ctx, {
      committeeId: args.committeeId, proposalId: args.proposalId,
    }),
  });

  return Object.freeze(defs);
}

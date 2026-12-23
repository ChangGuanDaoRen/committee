// 路由（POC-06）。
//
// 简单的前缀/精确匹配路由，不引入框架。
// 所有写请求强制：Session → CSRF → Same-Origin → 领域 API 授权。

import { HttpError, HTTP_ERROR, sendJson, wrapHandler } from './http-errors.mjs';
import {
  assertSameOrigin, readJsonBody, securityHeaders,
} from './http-security.mjs';

/**
 * 把领域错误映射成 HTTP 状态码。
 *
 * 授权/归属/不存在类错误必须映射到 4xx，不能被当成 500 —— 否则
 * 客户端无法区分「没权限」与「服务器坏了」，日志也会误报。
 */
function mapDomainError(error) {
  if (Number.isInteger(error?.status)) {
    return { status: error.status, message: error.message ?? '请求失败' };
  }
  const code = String(error?.code ?? '');
  const message = String(error?.message ?? '请求失败').slice(0, 300);

  // 授权 / 归属 / 分类
  if (/AUTH_|_ACCESS_DENIED|_OWNER_REQUIRED|_SCOPE_MISMATCH|_ROLE_ASSIGNMENT_REQUIRED|_CLASSIFICATION_MISMATCH/.test(code)) {
    return { status: 403, message };
  }
  // 不存在
  if (/_NOT_FOUND$/.test(code)) {
    return { status: 404, message };
  }
  // 输入 / 校验
  if (/INVALID|UNKNOWN_FIELD|UNKNOWN_ACTION|TOO_LARGE|NOT_IMPLEMENTED|_CONFLICT$|REVISION_CONFLICT/.test(code)) {
    return { status: 400, message };
  }
  // 其它领域错误：保守当 400（有明确错误码说明是业务拒绝，不是内部故障）
  if (code !== '' && !/^HTTP_INTERNAL$/.test(code)) {
    return { status: 400, message };
  }
  return { status: 500, message: '服务器内部错误' };
}

/** 写方法集合。 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * 创建路由表。
 *
 * @param {object} deps
 * @param {object} deps.api createApi 的返回
 * @param {object} deps.sessions
 * @param {object} deps.csrf
 * @param {object} deps.rateLimiter
 * @param {function} deps.setSessionCookie (res, sessionId) => void
 * @param {function} deps.clearSessionCookie (res) => void
 */
export function createRouter({
  api, sessions, csrf, rateLimiter, setSessionCookie, clearSessionCookie,
}) {
  /**
   * 每个请求的公共处理：安全头、Session、CSRF、限流。
   */
  /** 登录/登出接口是唯一允许无 Session 的写接口。 */
  function isAuthEndpoint(path, method) {
    return path === '/api/v1/session' && (method === 'POST' || method === 'DELETE');
  }

  async function prepare(req, res, { isWrite, path, method }) {
    // Rate limit（按 IP + 路径前缀）
    const rl = rateLimiter.check(`${req.socket.remoteAddress}:${req.url.split('?')[0]}`);
    if (!rl.ok) {
      throw new HttpError(429, HTTP_ERROR.TOO_MANY_REQUESTS, '请求过于频繁');
    }

    // Session（从 Cookie）
    const cookieHeader = req.headers.cookie ?? '';
    const sid = parseCookie(cookieHeader, 'committee_sid');
    const session = sid ? sessions.get(sid) : null;

    if (isWrite && !isAuthEndpoint(path, method)) {
      // 写请求：必须有 Session
      if (!session) {
        throw new HttpError(401, HTTP_ERROR.UNAUTHORIZED, '写操作需要登录');
      }
      // Same-Origin
      assertSameOrigin(req, { expectedPort: req.socket.localPort });
      // CSRF
      const token = req.headers['x-csrf-token'];
      if (!csrf.verify(sid, token)) {
        throw new HttpError(403, HTTP_ERROR.CSRF, 'CSRF Token 无效');
      }
    }

    return { session, sessionId: sid };
  }

  /** 解析 Cookie。 */
  function parseCookie(header, name) {
    for (const part of header.split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k === name) return rest.join('=');
    }
    return null;
  }

  /**
   * 处理一个 API 请求。
   */
  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? '127.0.0.1'}`);
    const path = url.pathname;
    const method = req.method;
    const isWrite = WRITE_METHODS.has(method);

    try {
      const { session, sessionId } = await prepare(req, res, { isWrite, path, method });
      const ctx = { session, sessionId, req, res, url };

      // ---- 认证相关（唯一允许无 Session 的写接口）----

      if (path === '/api/v1/session' && method === 'GET') {
        return sendJson(res, 200, {
          authenticated: Boolean(session),
          persona: session?.persona ?? null,
          principalId: session ? session.principalId : null,
          csrfToken: session ? csrf.issue(sessionId) : null,
          personas: sessions.listPersonas(),
        }, securityHeaders({ isApi: true }));
      }

      if (path === '/api/v1/session' && method === 'POST') {
        // Demo 身份选择：只接受服务端固定别名
        assertSameOrigin(req, { expectedPort: req.socket.localPort });
        const body = await readJsonBody(req);
        const persona = body.persona;
        if (typeof persona !== 'string' || persona === '') {
          throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 persona 别名');
        }
        const created = await sessions.createForPersona(persona);
        const token = csrf.issue(created.sessionId);
        setSessionCookie(res, created.sessionId);
        return sendJson(res, 200, {
          authenticated: true,
          persona: created.persona,
          principalId: created.principalId,
          csrfToken: token,
        }, securityHeaders({ isApi: true }));
      }

      if (path === '/api/v1/session' && method === 'DELETE') {
        if (sessionId) {
          sessions.revoke(sessionId);
          csrf.revoke(sessionId);
        }
        clearSessionCookie(res);
        return sendJson(res, 200, { authenticated: false }, securityHeaders({ isApi: true }));
      }

      // ---- Security Center（POC-08）----
      // Root 状态不需要登录：登录页要先知道是否已注册 Root。
      if (path === '/api/v1/security/root-status' && method === 'GET') {
        return sendJson(res, 200, api.rootStatus(ctx), securityHeaders({ isApi: true }));
      }

      // ---- 以下所有接口都要求 Session ----

      if (path === '/api/v1/status' && method === 'GET') {
        return sendJson(res, 200, api.status(ctx), securityHeaders({ isApi: true }));
      }

      if (path === '/api/v1/dashboard' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.dashboard(ctx), securityHeaders({ isApi: true }));
      }

      // Security Center
      if (path === '/api/v1/security/posture' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.securityPosture(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/security/sqlite-encryption' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.sqliteEncryption(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/security/auth-diagnostics' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.authDiagnostics(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/security/backup' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.backupStatus(ctx), securityHeaders({ isApi: true }));
      }

      // Operations Center（POC-09）
      if (path === '/api/v1/operations/runtime' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.runtimeOperations(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/operations/sandbox' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.sandboxOperations(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/operations/recovery' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.recoveryOperations(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/operations/integrity' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.integrityAudit(ctx), securityHeaders({ isApi: true }));
      }

      // Organization
      if (path === '/api/v1/organization/committees' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.committees(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/organization/principals' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.principals(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/organization/memberships' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.memberships(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/organization/roles' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.roles(ctx), securityHeaders({ isApi: true }));
      }

      // Authorization
      if (path === '/api/v1/authorization/mandates' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.mandates(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/authorization/delegations' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.delegations(ctx), securityHeaders({ isApi: true }));
      }

      // Governance
      const govMatch = path.match(/^\/api\/v1\/governance\/(meetings|proposals|votes|decisions|minutes)$/);
      if (govMatch && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.governanceList(ctx, govMatch[1]), securityHeaders({ isApi: true }));
      }

      // Runtime & Audit
      if (path === '/api/v1/runtime/runs' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.runs(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/audit/tool-invocations' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.toolInvocations(ctx), securityHeaders({ isApi: true }));
      }

      // Knowledge
      if (path === '/api/v1/knowledge/spaces' && method === 'GET') {
        return sendJson(res, 200, api.knowledgeSpaces(), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/items' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeItems(ctx, url.searchParams), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/items' && method === 'POST') {
        api.requireSession(ctx);
        const body = await readJsonBody(req);
        const result = await api.createKnowledgeItem(ctx, body);
        return sendJson(res, 201, result, securityHeaders({ isApi: true }));
      }
      const kItemMatch = path.match(/^\/api\/v1\/knowledge\/items\/([^/]+)$/);
      if (kItemMatch && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeItem(ctx, kItemMatch[1]), securityHeaders({ isApi: true }));
      }
      const kVerMatch = path.match(/^\/api\/v1\/knowledge\/items\/([^/]+)\/versions$/);
      if (kVerMatch && method === 'POST') {
        api.requireSession(ctx);
        const body = await readJsonBody(req);
        const result = await api.addKnowledgeVersion(ctx, kVerMatch[1], body);
        return sendJson(res, 201, result, securityHeaders({ isApi: true }));
      }
      const kArchMatch = path.match(/^\/api\/v1\/knowledge\/items\/([^/]+)\/archive$/);
      if (kArchMatch && method === 'POST') {
        api.requireSession(ctx);
        const result = await api.archiveKnowledgeItem(ctx, kArchMatch[1]);
        return sendJson(res, 200, result, securityHeaders({ isApi: true }));
      }

      // ---- POC-10：知识来源 / Obsidian CLI / 提案 / 实例 ----
      if (path === '/api/v1/knowledge/sources' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeSources(ctx), securityHeaders({ isApi: true }));
      }
      const ksStatusMatch = path.match(/^\/api\/v1\/knowledge\/sources\/([^/]+)$/);
      if (ksStatusMatch && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200,
          await api.knowledgeSourceStatus(ctx, decodeURIComponent(ksStatusMatch[1])),
          securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/obsidian/status' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.obsidianStatus(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/obsidian/vaults' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.obsidianVaults(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/documents' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.knowledgeDocuments(ctx, url.searchParams),
          securityHeaders({ isApi: true }));
      }
      // 文档路径以查询参数传递（路径含 /，不适合放在 URL path 段里）
      if (path === '/api/v1/knowledge/document' && method === 'GET') {
        api.requireSession(ctx);
        const sourceId = url.searchParams.get('sourceId');
        const rel = url.searchParams.get('path');
        if (!sourceId || !rel) {
          throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 sourceId 与 path');
        }
        return sendJson(res, 200, await api.knowledgeDocument(ctx, sourceId, rel),
          securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/document/backlinks' && method === 'GET') {
        api.requireSession(ctx);
        const sourceId = url.searchParams.get('sourceId');
        const rel = url.searchParams.get('path');
        if (!sourceId || !rel) {
          throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 sourceId 与 path');
        }
        return sendJson(res, 200, await api.knowledgeDocumentBacklinks(ctx, sourceId, rel),
          securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/search' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.knowledgeSearch(ctx, url.searchParams),
          securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/projects' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeProjects(ctx), securityHeaders({ isApi: true }));
      }
      const kpMatch = path.match(/^\/api\/v1\/knowledge\/projects\/([^/]+)$/);
      if (kpMatch && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeProject(ctx, decodeURIComponent(kpMatch[1])),
          securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/proposals' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeProposals(ctx, url.searchParams),
          securityHeaders({ isApi: true }));
      }
      const kprMatch = path.match(/^\/api\/v1\/knowledge\/proposals\/([^/]+)$/);
      if (kprMatch && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeProposal(ctx, decodeURIComponent(kprMatch[1])),
          securityHeaders({ isApi: true }));
      }
      const kprApplyMatch = path.match(/^\/api\/v1\/knowledge\/proposals\/([^/]+)\/apply$/);
      if (kprApplyMatch && method === 'POST') {
        api.requireSession(ctx);
        return sendJson(res, 200,
          await api.applyKnowledgeProposal(ctx, decodeURIComponent(kprApplyMatch[1])),
          securityHeaders({ isApi: true }));
      }
      // POC-11：Knowledge Operations / Graph / WorkPackage / Windows sandbox
      if (path === '/api/v1/knowledge/metrics' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.knowledgeMetrics(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/graph/overview' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.knowledgeGraphOverview(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/graph/project' && method === 'GET') {
        api.requireSession(ctx);
        const projectId = url.searchParams.get('projectId');
        if (!projectId) throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 projectId');
        return sendJson(res, 200, await api.knowledgeGraphProject(ctx, projectId),
          securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/work/reconcile' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.workReconcile(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/knowledge/work' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.workList(ctx, url.searchParams), securityHeaders({ isApi: true }));
      }
      const workMatch = path.match(/^\/api\/v1\/knowledge\/work\/([^/]+)$/);
      if (workMatch && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.workGet(ctx, decodeURIComponent(workMatch[1])),
          securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/operations/sandbox/windows' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.windowsSandboxStatus(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/operations/instance' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, api.instanceStatus(ctx), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/readiness' && method === 'GET') {
        api.requireSession(ctx);
        return sendJson(res, 200, await api.readiness(ctx), securityHeaders({ isApi: true }));
      }

      // Migration
      if (path === '/api/v1/migration/sources' && method === 'GET') {
        return sendJson(res, 200, api.migrationSources(), securityHeaders({ isApi: true }));
      }
      if (path === '/api/v1/migration/status' && method === 'GET') {
        return sendJson(res, 200, api.migrationStatus(ctx, url.searchParams), securityHeaders({ isApi: true }));
      }

      throw new HttpError(404, HTTP_ERROR.NOT_FOUND, '接口不存在');
    } catch (error) {
      const { status, message } = mapDomainError(error);
      sendJson(res, status, {
        error: {
          code: error?.code ?? HTTP_ERROR.INTERNAL,
          message,
        },
      }, securityHeaders({ isApi: true }));
    }
  }

  return { handle, wrapHandler };
}

// API 实现（POC-07 / POC-08）。
//
// POC-06 的真实问题：本文件直接访问 `committee.__internal.store` /
// `runStore` / `journal`，并用「是委员会成员」代替完整读取授权。
//
// POC-07 修复：**只通过 committee.queries 的受控 Query Facade 读数据**，
// 每个查询都经过 Policy Gate 与逐项归属过滤。
//
// 原则：
// 1. 身份只来自服务端 Session 的 ActorContext。
// 2. 不接受 body / query 里的 principalId / actorRef / mandateIds 作为身份。
// 3. 不访问 __internal，不访问底层 Store / Journal / RunStore。
// 4. 不返回整个数据库投影。
// 5. 逐项做权限过滤。

import { HttpError, HTTP_ERROR } from '../http-errors.mjs';
import { listSources } from '../../migration/legacy-source-catalog.mjs';
import { listAssetMap } from '../../migration/my-agent-asset-mapper.mjs';
import { buildNotScannedReport } from '../../migration/migration-report.mjs';

/**
 * 创建 API 处理器。
 *
 * @param {object} deps
 * @param {object} deps.committee openCommittee 的返回值
 * @param {object} deps.sessions Session Registry
 * @param {object} deps.csrf CSRF tokens
 * @param {string} deps.mode
 * @param {string} [deps.version]
 */
export function createApi({ committee, sessions, csrf, mode, version = '0.8.0' }) {
  /** 从请求上下文取已认证 Session。 */
  function requireSession(ctx) {
    if (!ctx.session) {
      throw new HttpError(401, HTTP_ERROR.UNAUTHORIZED, '需要登录');
    }
    return ctx.session;
  }

  /** 取 ActorContext（只来自 Session）。 */
  function actorOf(ctx) {
    const s = requireSession(ctx);
    return s.actorContext;
  }

  /** 取必填的 committeeId 查询参数。 */
  function requireCommitteeId(ctx) {
    const cid = ctx.url?.searchParams?.get('committeeId');
    if (!cid) {
      throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 committeeId');
    }
    return cid;
  }

  // ---- 系统 ----

  function status(ctx) {
    return {
      mode,
      version,
      node: process.version,
      productionLocked: mode === 'production_locked',
      testOnly: mode === 'test_only',
      authenticated: Boolean(ctx.session),
      personas: sessions.listPersonas(),
      meta: committee.meta,
    };
  }

  // ---- Dashboard（每个计数走对应查询授权）----

  function dashboard(ctx) {
    const actor = actorOf(ctx);
    const data = committee.queries.dashboard(actor);
    const integrity = committee.queries.checkOrganizationIntegrity();
    return {
      mode,
      counts: {
        ...data.counts,
        // 知识计数同样受限
        knowledgeItems: safeKnowledgeCount(actor),
      },
      integrity: {
        ok: integrity.integrity.ok,
        invariants: integrity.invariants.ok,
        projection: integrity.projection.ok,
      },
      adapters: committee.runtimeAdapters.list().map((a) => ({
        adapterId: a.adapterId,
        enabled: a.enabled,
        testOnly: a.testOnly,
        capabilities: a.capabilities,
      })),
    };
  }

  function safeKnowledgeCount(actor) {
    try {
      return committee.knowledge.search(actor, { query: '' }).returned;
    } catch {
      return 0;
    }
  }

  // ---- Organization ----

  function committees(ctx) {
    return { committees: committee.queries.organization.listCommittees(actorOf(ctx)) };
  }

  function principals(ctx) {
    return {
      principals: committee.queries.organization.listPrincipals(actorOf(ctx), {
        committeeId: requireCommitteeId(ctx),
      }),
    };
  }

  function memberships(ctx) {
    return {
      memberships: committee.queries.organization.listMemberships(actorOf(ctx), {
        committeeId: requireCommitteeId(ctx),
      }),
    };
  }

  function roles(ctx) {
    return committee.queries.organization.listRoles(actorOf(ctx), {
      committeeId: requireCommitteeId(ctx),
    });
  }

  // ---- Authorization ----

  function mandates(ctx) {
    return {
      mandates: committee.queries.authorization.listMandates(actorOf(ctx), {
        committeeId: requireCommitteeId(ctx),
      }),
    };
  }

  function delegations(ctx) {
    return {
      delegations: committee.queries.authorization.listDelegations(actorOf(ctx), {
        committeeId: requireCommitteeId(ctx),
      }),
    };
  }

  // ---- Governance ----

  function governanceList(ctx, kind) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    const map = {
      meetings: () => ({ meetings: committee.queries.governance.listMeetings(actor, { committeeId }) }),
      proposals: () => ({ proposals: committee.queries.governance.listProposals(actor, { committeeId }) }),
      votes: () => ({ votes: committee.queries.governance.listVotes(actor, { committeeId }) }),
      decisions: () => ({ decisions: committee.queries.governance.listDecisions(actor, { committeeId }) }),
      minutes: () => ({ minutes: committee.queries.governance.listMinutes(actor, { committeeId }) }),
    };
    const fn = map[kind];
    if (!fn) throw new HttpError(404, HTTP_ERROR.NOT_FOUND, `未知治理资源：${kind}`);
    return fn();
  }

  // ---- Runtime & Audit ----

  function runs(ctx) {
    return {
      runs: committee.queries.runtime.listRuns(actorOf(ctx), {
        committeeId: requireCommitteeId(ctx),
      }),
    };
  }

  function toolInvocations(ctx) {
    return {
      invocations: committee.queries.execution.listToolInvocations(actorOf(ctx), {
        committeeId: requireCommitteeId(ctx),
      }),
    };
  }

  // ---- Knowledge ----

  function knowledgeSpaces() {
    return { spaces: committee.knowledge.spaces() };
  }

  function knowledgeItems(ctx, query) {
    const actor = actorOf(ctx);
    return committee.knowledge.search(actor, {
      query: query.get('q') ?? '',
      filter: {
        kind: query.get('kind') ?? undefined,
        classification: query.get('classification') ?? undefined,
        committeeId: query.get('committeeId') ?? undefined,
      },
    });
  }

  function knowledgeItem(ctx, itemId) {
    const actor = actorOf(ctx);
    return {
      item: committee.knowledge.getItem(actor, itemId),
      versions: committee.knowledge.listVersions(actor, itemId),
      references: committee.knowledge.listReferences(actor, itemId),
    };
  }

  async function createKnowledgeItem(ctx, body) {
    return committee.knowledge.createItem(actorOf(ctx), {
      kind: body.kind,
      title: body.title,
      summary: body.summary ?? '',
      contentType: body.contentType ?? 'text/plain',
      content: body.content ?? '',
      classification: body.classification,
      ownerPrincipalId: body.ownerPrincipalId ?? null,
      committeeId: body.committeeId ?? null,
      roleDefinitionId: body.roleDefinitionId ?? null,
      sourceRef: body.sourceRef ?? null,
    });
  }

  async function addKnowledgeVersion(ctx, itemId, body) {
    return committee.knowledge.addVersion(actorOf(ctx), {
      itemId,
      content: body.content ?? '',
      contentType: body.contentType ?? null,
      changeSummary: body.changeSummary ?? '',
    });
  }

  async function archiveKnowledgeItem(ctx, itemId) {
    return committee.knowledge.archiveItem(actorOf(ctx), { itemId });
  }

  // ---- Migration ----

  function migrationSources() {
    return {
      sources: listSources(),
      scanned: false,
      status: 'NOT SCANNED',
      importExecutorAvailable: false,
    };
  }

  function migrationStatus(ctx, query) {
    const alias = query.get('source') ?? 'central';
    if (!['central', 'my-agent'].includes(alias)) {
      throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, `未知来源别名：${alias}`);
    }
    return {
      ...buildNotScannedReport({ sourceAlias: alias }),
      assetMap: alias === 'my-agent' ? listAssetMap() : undefined,
    };
  }

  // ---- Security Center（POC-08）----

  /**
   * Root 状态（无需登录：登录页需要知道是否已注册 Root）。
   *
   * 只返回聚合状态，不返回任何凭据标识。
   */
  function rootStatus(ctx) {
    return committee.auth.getRootStatus();
  }

  /**
   * 完整安全状态（需要登录）。
   *
   * 数据全部来自服务端真实探测；前端不做推断。
   */
  async function securityPosture(ctx) {
    actorOf(ctx);
    const posture = await committee.security.getPosture();
    return posture;
  }

  /** SQLite 加密评估（真实读文件）。 */
  function sqliteEncryption(ctx) {
    actorOf(ctx);
    return committee.security.sqliteEncryptionReport();
  }

  /** 认证诊断（需要 Root 会话）。 */
  function authDiagnostics(ctx) {
    const actor = actorOf(ctx);
    return {
      root: committee.auth.getRootStatus(),
      credentials: committee.auth.listCredentials({ actorContext: actor }),
      sessions: committee.auth.listSessions({ actorContext: actor }),
      audit: committee.auth.listAudit({ actorContext: actor, limit: 50 }),
      integrity: committee.auth.checkIntegrity({ actorContext: actor }),
    };
  }

  // ---- Operations Center（POC-09）----

  /**
   * Runtime Operations：Run / Outbox / Worker 状态。
   *
   * 只读。取消与重试走独立端点，且不直接操作 Docker。
   */
  function runtimeOperations(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    // 复用受控查询（Run 只看自己的，且需要 runtime.run.read 授权）
    const runs = committee.queries.runtime.listRuns(actor, { committeeId });
    // Outbox 状态也通过受控查询获取（与 Run 同一归属过滤）
    const myOutbox = committee.queries.runtime.listOutbox
      ? committee.queries.runtime.listOutbox(actor, { committeeId })
      : [];

    return {
      runs: runs.map((r) => ({
        runId: r.runId,
        status: r.status,
        adapterId: r.adapterId,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
      outbox: myOutbox.map((o) => ({
        commandId: o.commandId,
        runId: o.runId,
        state: o.state,
        attempts: o.attempts,
        lastError: o.lastError,
        containerId: o.containerId,
        dispatchedAt: o.dispatchedAt,
        acknowledgedAt: o.acknowledgedAt,
        leaseUntilMs: o.leaseUntilMs,
      })),
      counts: {
        total: runs.length,
        active: runs.filter((r) => !['completed', 'failed', 'cancelled', 'outcome_unknown']
          .includes(r.status)).length,
        outcomeUnknown: runs.filter((r) => r.status === 'outcome_unknown').length,
        pendingOutbox: myOutbox.filter((o) => o.state === 'pending').length,
        unknownOutbox: myOutbox.filter((o) => o.state === 'outcome_unknown').length,
      },
    };
  }

  /**
   * Sandbox Operations：Docker 与容器状态。
   *
   * 不返回 Docker 原始命令接口，只返回聚合状态。
   */
  async function sandboxOperations(ctx) {
    actorOf(ctx);
    const env = await committee.security.sandboxEnvironment?.() ?? null;
    return {
      docker: env
        ? {
          available: env.dockerAvailable,
          engineVersion: env.dockerEngineVersion,
          errorKind: env.dockerErrorKind,
          osIsolationAvailable: env.osIsolationAvailable,
          verdict: env.verdict,
        }
        : { available: false, note: '未探测' },
      // 明确：本阶段 Worker 容器化代码已实现，但本机无 Docker 无法实跑
      workerContainerized: 'implemented_not_verified',
      note: 'Worker 容器化已实现（Docker Worker Adapter）；本机无 Docker Engine 时 fail-closed',
    };
  }

  /**
   * Recovery Operations：未完成 Run、过期 Lease、孤儿容器、完整性问题。
   *
   * 只读诊断。重试走独立端点且只允许明确安全的命令。
   */
  function recoveryOperations(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    // 只通过受控查询；生产模式下 queries 仍可用（只是数据为空）
    const diagnostics = committee.queries.recovery
      ? committee.queries.recovery(actor, { committeeId })
      : null;
    if (!diagnostics) {
      return { available: false, reason: '本实例不提供 Recovery 诊断查询' };
    }
    const { runs, expired, orphans } = diagnostics;

    return {
      available: true,
      activeRuns: runs.filter((r) => !['completed', 'failed', 'cancelled', 'outcome_unknown']
        .includes(r.status)).map((r) => ({ runId: r.runId, status: r.status })),
      expiredLeases: expired.map((o) => ({
        commandId: o.commandId, runId: o.runId, leaseUntilMs: o.leaseUntilMs,
      })),
      orphanOutbox: orphans.map((o) => ({
        commandId: o.commandId, runId: o.runId, state: o.state,
      })),
      outcomeUnknown: runs.filter((r) => r.status === 'outcome_unknown')
        .map((r) => ({ runId: r.runId })),
      counts: {
        activeRuns: runs.filter((r) => !['completed', 'failed', 'cancelled', 'outcome_unknown']
          .includes(r.status)).length,
        expiredLeases: expired.length,
        orphanOutbox: orphans.length,
        outcomeUnknown: runs.filter((r) => r.status === 'outcome_unknown').length,
      },
    };
  }

  /** 完整性审计（只读，不修复）。 */
  function integrityAudit(ctx) {
    actorOf(ctx);
    if (typeof committee.queries.integrityAudit !== 'function') {
      return { available: false, reason: '本实例不提供完整性审计查询' };
    }
    return committee.queries.integrityAudit();
  }

  // ---- POC-10：知识来源与实例状态（全部经受控门面）----

  /**
   * 列出知识来源。
   *
   * 只返回 Committee 内部标识与能力声明，不含任何本机路径。
   */
  function knowledgeSources(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return {
      sources: committee.knowledgeSources.listSources(actor, { committeeId }),
      projects: committee.knowledgeSources.listProjects(actor, { committeeId }),
    };
  }

  /** 单个来源状态（CLI 是否可用、Vault 是否可解析）。 */
  async function knowledgeSourceStatus(ctx, sourceId) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.getSourceStatus(actor, { committeeId, sourceId });
  }

  /** Obsidian CLI 全局状态（只读探测；不启动应用、不改配置）。 */
  async function obsidianStatus(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    const sources = committee.knowledgeSources.listSources(actor, { committeeId });
    const vaults = await committee.knowledgeSources.listVaults(actor, { committeeId });
    return {
      cliAvailable: vaults.available,
      vaultCount: vaults.vaults.length,
      registeredSourceCount: sources.length,
      note: vaults.available
        ? '通过 Obsidian 官方 CLI 探测；不返回本机路径。'
        : 'Obsidian CLI 不可用：知识来源功能不可用（不退化到文件系统读写）。',
    };
  }

  /** Obsidian Vault 列表（名称与「是否有路径」的布尔值，不含路径）。 */
  async function obsidianVaults(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.listVaults(actor, { committeeId });
  }

  /** 知识搜索（按来源）。 */
  async function knowledgeSearch(ctx, params) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    const sourceId = params.get('sourceId');
    const query = params.get('query');
    if (!sourceId) throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 sourceId');
    if (!query) throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 query');
    return committee.knowledgeSources.searchDocuments(actor, {
      committeeId,
      sourceId,
      query,
      folder: params.get('folder') ?? null,
      limit: params.get('limit') ? Number(params.get('limit')) : 30,
    });
  }

  /** 文档列表（按来源）。 */
  async function knowledgeDocuments(ctx, params) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    const sourceId = params.get('sourceId');
    if (!sourceId) throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '必须提供 sourceId');
    return {
      documents: committee.knowledgeSources.listDocuments(actor, {
        committeeId,
        sourceId,
        folder: params.get('folder') ?? null,
        ext: params.get('ext') ?? 'md',
      }),
    };
  }

  /** 读取一个文档。 */
  async function knowledgeDocument(ctx, sourceId, relativePath) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.getDocument(actor, {
      committeeId, sourceId, path: relativePath,
    });
  }

  /** 文档反向链接。 */
  async function knowledgeDocumentBacklinks(ctx, sourceId, relativePath) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.getBacklinks(actor, {
      committeeId, sourceId, path: relativePath,
    });
  }

  /** 项目列表与详情。 */
  function knowledgeProjects(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return { projects: committee.knowledgeSources.listProjects(actor, { committeeId }) };
  }

  function knowledgeProject(ctx, projectId) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.getProject(actor, { committeeId, projectId });
  }

  /** 提案列表与详情。 */
  function knowledgeProposals(ctx, params) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return {
      proposals: committee.knowledgeSources.listProposals(actor, {
        committeeId,
        sourceId: params.get('sourceId') ?? null,
        status: params.get('status') ?? null,
        limit: params.get('limit') ? Number(params.get('limit')) : 20,
      }),
    };
  }

  function knowledgeProposal(ctx, proposalId) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.getProposal(actor, { committeeId, proposalId });
  }

  /**
   * 应用提案（高风险）。
   *
   * 需要：已批准 + CAS 通过。UI 只显示结果，不提供"跳过校验"的选项。
   */
  function applyKnowledgeProposal(ctx, proposalId) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.applyProposal(actor, { committeeId, proposalId });
  }

  // ---- POC-11：Knowledge Operations / Graph / WorkPackage / Native sandbox ----

  /** 调度指标（不含正文、不含路径）。 */
  function knowledgeMetrics(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeSources.getMetrics(actor, { committeeId }) ?? {
      note: '本实例未启用 CLI 调度器',
    };
  }

  /** 图谱概览（只按可见来源；不泄漏全库数量）。 */
  async function knowledgeGraphOverview(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeGraph.overview(actor, { committeeId });
  }

  /** 项目子图。 */
  async function knowledgeGraphProject(ctx, projectId) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.knowledgeGraph.project(actor, { committeeId, projectId });
  }

  /** WorkPackage 列表。 */
  function workList(ctx, params) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return {
      workPackages: committee.workPackages.list(actor, {
        committeeId,
        status: params.get('status') ?? null,
        projectId: params.get('projectId') ?? null,
      }),
    };
  }

  /** 跨 Store 对账（只读）：不一致清单与可推进建议。 */
  function workReconcile(ctx) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    return committee.workPackages.reconcileScan(actor, { committeeId });
  }

  /** WorkPackage 详情（含上下文清单与链接）。 */
  function workGet(ctx, workId) {
    const actor = actorOf(ctx);
    const committeeId = requireCommitteeId(ctx);
    const w = committee.workPackages.get(actor, { committeeId, workId });
    const manifest = w.contextManifestId
      ? committee.workPackages.getContext(actor, { committeeId, workId })
      : null;
    return {
      workPackage: w,
      contextManifest: manifest
        ? { manifestId: manifest.manifestId, manifestHash: manifest.manifestHash, sources: manifest.sources }
        : null,
      links: committee.workPackages.links(actor, { committeeId, workId }),
    };
  }

  /** Windows 原生沙箱状态（真实探测）。 */
  function windowsSandboxStatus(ctx) {
    actorOf(ctx);
    return committee.security.windowsSandbox();
  }

  /** 本机实例状态（锁、PID、是否需人工恢复），不含路径。 */
  function instanceStatus(ctx) {
    actorOf(ctx);
    const observed = committee.instance.inspect();
    return {
      enabled: committee.instance.enabled,
      instanceId: committee.instance.instanceId,
      dataDirIdentity: committee.instance.dataDirIdentity,
      acquiredAt: committee.instance.acquiredAt,
      lock: {
        state: observed.state,
        held: observed.held,
        pid: observed.pid ?? null,
        pidAlive: observed.pidAlive ?? null,
        pidReuseRisk: observed.pidReuseRisk ?? false,
        heartbeatAt: observed.heartbeatAt ?? null,
        heartbeatAgeMs: observed.heartbeatAgeMs ?? null,
        leaseMs: observed.leaseMs ?? committee.instance.leaseMs,
        needsManualRecovery: observed.needsManualRecovery ?? false,
        confirmInstanceId: observed.confirmInstanceId ?? null,
        reason: observed.reason ?? null,
      },
    };
  }

  /** 就绪度维度（真实探测）。 */
  async function readiness(ctx) {
    actorOf(ctx);
    return committee.readiness();
  }

  /** 备份状态（需要登录）。 */
  function backupStatus(ctx) {
    actorOf(ctx);
    return {
      defaultDir: committee.backup.defaultDir,
      quiesce: committee.backup.quiesceStats(),
      encryptedByDefault: true,
      note: '备份默认加密并用 HMAC 签名；恢复只做 staging，不覆盖现有数据。',
    };
  }

  return Object.freeze({
    status, dashboard,
    committees, principals, memberships, roles,
    mandates, delegations,
    governanceList,
    runs, toolInvocations,
    knowledgeSpaces, knowledgeItems, knowledgeItem,
    createKnowledgeItem, addKnowledgeVersion, archiveKnowledgeItem,
    migrationSources, migrationStatus,
    rootStatus, securityPosture, sqliteEncryption, authDiagnostics, backupStatus,
    knowledgeSources, knowledgeSourceStatus, obsidianStatus, obsidianVaults,
    knowledgeSearch, knowledgeDocuments, knowledgeDocument, knowledgeDocumentBacklinks,
    knowledgeProjects, knowledgeProject, knowledgeProposals, knowledgeProposal,
    applyKnowledgeProposal, instanceStatus, readiness,
    knowledgeMetrics, knowledgeGraphOverview, knowledgeGraphProject,
    workList, workGet, workReconcile, windowsSandboxStatus,
    runtimeOperations, sandboxOperations, recoveryOperations, integrityAudit,
    requireSession, actorOf, requireCommitteeId,
  });
}

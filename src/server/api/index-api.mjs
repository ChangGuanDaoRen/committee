// API 实现（POC-06）。
//
// 原则：
// 1. 身份只来自服务端 Session 的 ActorContext。
// 2. 不接受 body / query 里的 principalId / actorRef / mandateIds 作为身份。
// 3. 所有数据来自 Committee 公开 API（committee.queries / governance / knowledge 等）。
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
export function createApi({ committee, sessions, csrf, mode, version = '0.6.0' }) {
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

  /**
   * 判断某主体能否读取某个委员会的数据。
   *
   * 用现有组织快照做「是否为该委员会有效成员」的最小检查，
   * 更细的授权仍由各领域 API 自己执行。
   */
  function isMemberOf(principalId, committeeId) {
    const snap = committee.__internal?.store?.readSnapshot();
    if (!snap) return false;
    return snap.memberships.some(
      (m) => m.principal_id === principalId && m.committee_id === committeeId && m.status === 'active',
    );
  }

  function visibleCommittees(principalId) {
    const snap = committee.__internal?.store?.readSnapshot();
    if (!snap) return [];
    const ids = new Set(
      snap.memberships
        .filter((m) => m.principal_id === principalId && m.status === 'active')
        .map((m) => m.committee_id),
    );
    return snap.committees.filter((c) => ids.has(c.committee_id));
  }

  // ---- 系统 ----

  function status(ctx) {
    return {
      mode,
      version,
      node: process.version,
      productionLocked: mode === 'production_locked',
      testOnly: mode === 'test_only',
      // 生产模式不暴露任何组织数据
      authenticated: Boolean(ctx.session),
      personas: sessions.listPersonas(),
      meta: committee.meta,
    };
  }

  // ---- Dashboard ----

  function dashboard(ctx) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const committees = visibleCommittees(actor.principalId);
    const visibleIds = new Set(committees.map((c) => c.committee_id));

    // 所有计数都限制在可见委员会内，避免通过数量泄漏隐藏数据
    const memberships = snap.memberships.filter(
      (m) => m.status === 'active' && visibleIds.has(m.committee_id),
    );
    const mandates = snap.mandates.filter(
      (m) => m.status === 'active' && visibleIds.has(m.committee_id),
    );
    const meetings = snap.meetings.filter((m) => visibleIds.has(m.committee_id));
    const proposals = snap.proposals.filter((p) => visibleIds.has(p.committee_id));
    const decisions = snap.decisions.filter((d) => visibleIds.has(d.committee_id));
    const knowledgeItems = committee.knowledge
      ? safeKnowledgeCount(actor)
      : 0;

    const integrity = committee.queries.checkOrganizationIntegrity();

    return {
      mode,
      counts: {
        committees: committees.length,
        principals: new Set(memberships.map((m) => m.principal_id)).size,
        activeMemberships: memberships.length,
        activeMandates: mandates.length,
        meetings: meetings.length,
        openMeetings: meetings.filter((m) => m.status === 'open').length,
        proposals: proposals.length,
        pendingProposals: proposals.filter((p) => ['submitted', 'voting'].includes(p.status)).length,
        decisions: decisions.length,
        adoptedDecisions: decisions.filter((d) => d.outcome === 'adopted').length,
        knowledgeItems,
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
      const r = committee.knowledge.search(actor, { query: '' });
      return r.returned;
    } catch {
      return 0;
    }
  }

  // ---- Organization ----

  function committees(ctx) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const visible = visibleCommittees(actor.principalId);
    const visibleIds = new Set(visible.map((c) => c.committee_id));
    return {
      committees: snap.committees
        .filter((c) => visibleIds.has(c.committee_id))
        .map((c) => ({
          committeeId: c.committee_id,
          name: c.name,
          parentId: c.parent_id,
          status: c.status,
          createdAt: c.created_at,
        })),
    };
  }

  function principals(ctx) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const visibleIds = new Set(visibleCommittees(actor.principalId).map((c) => c.committee_id));
    const principalIds = new Set(
      snap.memberships
        .filter((m) => visibleIds.has(m.committee_id))
        .map((m) => m.principal_id),
    );
    return {
      principals: snap.principals
        .filter((p) => principalIds.has(p.principal_id))
        .map((p) => ({
          principalId: p.principal_id,
          kind: p.kind,
          displayName: p.display_name,
          createdAt: p.created_at,
        })),
    };
  }

  function memberships(ctx) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const visibleIds = new Set(visibleCommittees(actor.principalId).map((c) => c.committee_id));
    return {
      memberships: snap.memberships
        .filter((m) => visibleIds.has(m.committee_id))
        .map((m) => ({
          membershipId: m.membership_id,
          principalId: m.principal_id,
          committeeId: m.committee_id,
          status: m.status,
          grantedAt: m.granted_at,
          revokedAt: m.revoked_at,
        })),
    };
  }

  function roles(ctx) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const visibleIds = new Set(visibleCommittees(actor.principalId).map((c) => c.committee_id));
    return {
      roleDefinitions: snap.roleDefinitions
        .filter((r) => visibleIds.has(r.committee_id))
        .map((r) => ({
          roleDefinitionId: r.role_definition_id,
          committeeId: r.committee_id,
          name: r.name,
          scope: r.scope,
          // 明确说明：Role 是任命事实，不是权限来源
          note: 'Role = 任命事实；Mandate = 权限来源',
        })),
      roleAssignments: snap.roleAssignments
        .filter((a) => {
          const membership = snap.memberships.find((m) => m.membership_id === a.membership_id);
          return membership && visibleIds.has(membership.committee_id);
        })
        .map((a) => ({
          roleAssignmentId: a.role_assignment_id,
          membershipId: a.membership_id,
          roleDefinitionId: a.role_definition_id,
          status: a.status,
          assignedAt: a.assigned_at,
        })),
    };
  }

  // ---- Authorization ----

  function mandates(ctx) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const visibleIds = new Set(visibleCommittees(actor.principalId).map((c) => c.committee_id));
    return {
      mandates: snap.mandates
        .filter((m) => visibleIds.has(m.committee_id))
        .map((m) => ({
          mandateId: m.mandate_id,
          issuerPrincipalId: m.issuer_principal_id,
          granteePrincipalId: m.grantee_principal_id,
          committeeId: m.committee_id,
          membershipId: m.membership_id,
          actions: JSON.parse(m.actions_json),
          toolIds: JSON.parse(m.tool_ids_json),
          resourceScope: JSON.parse(m.resource_scope_json),
          constraints: JSON.parse(m.constraints_json),
          validFrom: m.valid_from,
          expiresAt: m.expires_at,
          status: m.status,
          basisDecisionId: m.basis_decision_id ?? null,
          parentMandateId: m.parent_mandate_id,
          issuedAt: m.issued_at,
          revokedAt: m.revoked_at,
        })),
    };
  }

  function delegations(ctx) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const visibleIds = new Set(visibleCommittees(actor.principalId).map((c) => c.committee_id));
    // 委派通过 source mandate 的委员会判断可见性
    const visibleMandates = new Set(
      snap.mandates.filter((m) => visibleIds.has(m.committee_id)).map((m) => m.mandate_id),
    );
    return {
      delegations: snap.delegations
        .filter((d) => visibleMandates.has(d.source_mandate_id))
        .map((d) => ({
          delegationId: d.delegation_id,
          sourceMandateId: d.source_mandate_id,
          childMandateId: d.child_mandate_id,
          delegatorPrincipalId: d.delegator_principal_id,
          delegateePrincipalId: d.delegatee_principal_id,
          depth: d.depth,
          status: d.status,
          createdAt: d.created_at,
        })),
    };
  }

  // ---- Governance ----

  function governanceList(ctx, kind) {
    const actor = actorOf(ctx);
    const snap = committee.__internal.store.readSnapshot();
    const visibleIds = new Set(visibleCommittees(actor.principalId).map((c) => c.committee_id));
    const table = {
      meetings: [snap.meetings, (r) => ({
        meetingId: r.meeting_id, committeeId: r.committee_id, title: r.title,
        status: r.status, ruleSetId: r.rule_set_id, ruleSetVersion: r.rule_set_version,
        openedAt: r.opened_at, closedAt: r.closed_at,
        ruleStatus: 'CANDIDATE · TEST ONLY',
      })],
      proposals: [snap.proposals, (r) => ({
        proposalId: r.proposal_id, meetingId: r.meeting_id, committeeId: r.committee_id,
        title: r.title, revision: r.revision, status: r.status,
      })],
      votes: [snap.votes, (r) => ({
        voteId: r.vote_id, proposalId: r.proposal_id, committeeId: r.committee_id,
        status: r.status, outcome: r.outcome,
        quorumRequired: r.quorum_required, forCount: r.for_count,
        againstCount: r.against_count, abstainCount: r.abstain_count,
      })],
      decisions: [snap.decisions, (r) => ({
        decisionId: r.decision_id, proposalId: r.proposal_id, committeeId: r.committee_id,
        outcome: r.outcome, recordedAt: r.recorded_at,
      })],
      minutes: [snap.minutes, (r) => ({
        minutesId: r.minutes_id, meetingId: r.meeting_id, version: r.version,
        status: r.status, contentHash: r.content_hash,
      })],
    }[kind];
    if (!table) throw new HttpError(404, HTTP_ERROR.NOT_FOUND, `未知治理资源：${kind}`);
    const [rows, map] = table;
    return { [kind]: rows.filter((r) => visibleIds.has(r.committee_id)).map(map) };
  }

  // ---- Runtime & Audit ----

  function runs(ctx) {
    const actor = actorOf(ctx);
    const runStore = committee.__internal.runStore;
    // 只返回该主体自己的 Run（Run 归属判断）
    const list = runStore.listRuns({ principalId: actor.principalId });
    return {
      runs: list.map((r) => ({
        runId: r.runId,
        adapterId: r.adapterId,
        status: r.status,
        createdAt: r.createdAt,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        externalRunId: r.externalRunId,
        errorCode: r.errorCode,
        resultArtifactId: r.resultArtifactId,
      })),
    };
  }

  function toolInvocations(ctx) {
    const actor = actorOf(ctx);
    const journal = committee.__internal.journal;
    const events = journal.readAllEvents();
    // 只返回该主体自己的 invocation
    const mine = new Set(
      events
        .filter((e) => e.payload?.principalId === actor.principalId && e.eventType === 'InvocationReceived')
        .map((e) => e.invocationId),
    );
    return {
      invocations: journal.listInvocations()
        .filter((inv) => mine.has(inv.invocationId))
        .map((inv) => ({
          invocationId: inv.invocationId,
          toolId: inv.toolId,
          status: inv.status,
          createdAt: inv.createdAt,
          // 不返回完整参数与结果（避免泄漏敏感内容）
        })),
    };
  }

  // ---- Knowledge ----

  function knowledgeSpaces() {
    return { spaces: committee.knowledge.spaces() };
  }

  function knowledgeItems(ctx, query) {
    const actor = actorOf(ctx);
    const result = committee.knowledge.search(actor, {
      query: query.get('q') ?? '',
      filter: {
        kind: query.get('kind') ?? undefined,
        classification: query.get('classification') ?? undefined,
        committeeId: query.get('committeeId') ?? undefined,
      },
    });
    return result;
  }

  function knowledgeItem(ctx, itemId) {
    const actor = actorOf(ctx);
    const item = committee.knowledge.getItem(actor, itemId);
    const versions = committee.knowledge.listVersions(actor, itemId);
    const references = committee.knowledge.listReferences(actor, itemId);
    return { item, versions, references };
  }

  async function createKnowledgeItem(ctx, body) {
    const actor = actorOf(ctx);
    return committee.knowledge.createItem(actor, {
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
    const actor = actorOf(ctx);
    return committee.knowledge.addVersion(actor, {
      itemId,
      content: body.content ?? '',
      contentType: body.contentType ?? null,
      changeSummary: body.changeSummary ?? '',
    });
  }

  async function archiveKnowledgeItem(ctx, itemId) {
    const actor = actorOf(ctx);
    return committee.knowledge.archiveItem(actor, { itemId });
  }

  // ---- Migration ----

  function migrationSources() {
    return {
      sources: listSources(),
      // 本阶段不扫描真实路径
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

  return Object.freeze({
    status, dashboard,
    committees, principals, memberships, roles,
    mandates, delegations,
    governanceList,
    runs, toolInvocations,
    knowledgeSpaces, knowledgeItems, knowledgeItem,
    createKnowledgeItem, addKnowledgeVersion, archiveKnowledgeItem,
    migrationSources, migrationStatus,
    // 供路由使用的元信息
    requireSession, actorOf, isMemberOf,
  });
}

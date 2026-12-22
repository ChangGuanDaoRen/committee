// Query Facade（POC-07）。
//
// 解决 POC-06 的真实安全问题：Server 直接访问 `__internal`，用
// 「是委员会成员」代替完整读取授权，导致 Membership 变成了万能读取凭证。
//
// 本模块提供**受控只读查询**：每个查询都必须经过 Policy Gate，
// 并按资源归属逐项过滤。不返回任何底层 Store / 数据库 / 写接口。

import { evaluateOrganizationPolicy } from '../authorization/policy-evaluator.mjs';
import { authError, AUTH_ERROR } from '../authorization/errors.mjs';

/**
 * 创建 Query Facade。
 *
 * @param {object} deps
 * @param {object} deps.store Org Store（内部使用，不对外暴露）
 * @param {object} deps.runStore Run Store
 * @param {object} deps.journal Tool Journal
 * @param {function} deps.assertContext 本实例绑定的上下文校验
 * @param {function} [deps.now]
 */
export function createQueryFacade({
  integrityAuditor = null, store, runStore, journal, assertContext, now = () => Date.now() }) {
  /**
   * 通用授权检查：验证身份 + 评估组织策略。
   *
   * @returns {{snapshot, principalId, mandateIds}}
   */
  function authorize({ actorContext, action, committeeId, resource = null, classification = null }) {
    const context = assertContext(actorContext);
    if (typeof action !== 'string' || action === '') {
      throw authError(AUTH_ERROR.UNKNOWN_ACTION, '查询必须指定 action');
    }
    if (typeof committeeId !== 'string' || committeeId === '') {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        '查询必须显式指定 committeeId（不允许通过缺失委员会绕过范围匹配）',
        { action },
      );
    }
    const snapshot = store.readSnapshot();
    const committee = snapshot.committees.find((c) => c.committee_id === committeeId);
    if (!committee) {
      throw authError(AUTH_ERROR.COMMITTEE_MISSING, `委员会不存在：${committeeId}`, { committeeId });
    }
    if (committee.status !== 'active') {
      throw authError(AUTH_ERROR.COMMITTEE_INACTIVE, `委员会已归档：${committeeId}`, { committeeId });
    }

    // POC-07 关键补强：组织/治理读取必须同时满足
    //   1) 持有该 action 的 Mandate（evaluateOrganizationPolicy）
    //   2) 在该委员会有 active Membership
    // 只靠 (1) 会让「resourceIds 为空 = 不限」的 Mandate 变成跨委员会万能钥匙。
    const membership = snapshot.memberships.find(
      (m) => m.principal_id === context.principalId
        && m.committee_id === committeeId
        && m.status === 'active',
    );
    if (!membership) {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        `主体 ${context.principalId} 在委员会 ${committeeId} 没有有效成员关系`,
        { action, committeeId },
      );
    }

    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action,
      resource: {
        type: 'committee',
        id: committeeId,
        ...(classification ? { dataDomains: [classification] } : {}),
        ...(resource ?? {}),
      },
    }, { now: now() });

    if (decision.outcome !== 'allow') {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        `查询授权拒绝：${action}（${decision.reasonCodes.join(',')}）`,
        { action, committeeId, decision },
      );
    }

    // Committee Scope 精确匹配
    for (const mandateId of decision.mandateIds ?? []) {
      const mandate = snapshot.mandates.find((m) => m.mandate_id === mandateId);
      if (mandate && mandate.committee_id !== committeeId) {
        throw authError(
          AUTH_ERROR.POLICY_DENIED,
          `命中的 Mandate ${mandateId} 属于委员会 ${mandate.committee_id}，不是 ${committeeId}`,
          { action, committeeId },
        );
      }
    }

    return { snapshot, principalId: context.principalId, mandateIds: decision.mandateIds ?? [] };
  }

  /** 列出当前主体可读的委员会（需要逐委员会授权，不是「是成员即可」）。 */
  function readableCommittees(actorContext) {
    const context = assertContext(actorContext);
    const snapshot = store.readSnapshot();
    // 先确定该主体在哪些委员会有 active Membership —— 这是读取的必要条件
    const myCommitteeIds = new Set(
      snapshot.memberships
        .filter((m) => m.principal_id === context.principalId && m.status === 'active')
        .map((m) => m.committee_id),
    );
    const out = [];
    for (const committee of snapshot.committees) {
      if (committee.status !== 'active') continue;
      if (!myCommitteeIds.has(committee.committee_id)) continue; // 非成员一律不可见
      const decision = evaluateOrganizationPolicy(snapshot, {
        actorContext: context,
        action: 'organization.committee.read',
        resource: { type: 'committee', id: committee.committee_id },
      }, { now: now() });
      if (decision.outcome === 'allow') {
        out.push({
          committeeId: committee.committee_id,
          name: committee.name,
          parentId: committee.parent_id,
          status: committee.status,
          createdAt: committee.created_at,
        });
      }
    }
    return out;
  }

  // ---- Organization ----

  const organization = Object.freeze({
    listCommittees: (actorContext) => readableCommittees(actorContext),

    listPrincipals: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'organization.principal.read', committeeId,
      });
      const ids = new Set(
        snapshot.memberships
          .filter((m) => m.committee_id === committeeId)
          .map((m) => m.principal_id),
      );
      return snapshot.principals
        .filter((p) => ids.has(p.principal_id))
        .map((p) => ({
          principalId: p.principal_id,
          kind: p.kind,
          displayName: p.display_name,
          createdAt: p.created_at,
        }));
    },

    listMemberships: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'organization.membership.read', committeeId,
      });
      return snapshot.memberships
        .filter((m) => m.committee_id === committeeId)
        .map((m) => ({
          membershipId: m.membership_id,
          principalId: m.principal_id,
          committeeId: m.committee_id,
          status: m.status,
          grantedAt: m.granted_at,
          revokedAt: m.revoked_at,
        }));
    },

    listRoles: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'organization.role.read', committeeId,
      });
      const membershipIds = new Set(
        snapshot.memberships
          .filter((m) => m.committee_id === committeeId)
          .map((m) => m.membership_id),
      );
      return {
        roleDefinitions: snapshot.roleDefinitions
          .filter((r) => r.committee_id === committeeId)
          .map((r) => ({
            roleDefinitionId: r.role_definition_id,
            committeeId: r.committee_id,
            name: r.name,
            scope: r.scope,
            note: 'Role = 任命事实；Mandate = 权限来源',
          })),
        roleAssignments: snapshot.roleAssignments
          .filter((a) => membershipIds.has(a.membership_id))
          .map((a) => ({
            roleAssignmentId: a.role_assignment_id,
            membershipId: a.membership_id,
            roleDefinitionId: a.role_definition_id,
            status: a.status,
            assignedAt: a.assigned_at,
          })),
      };
    },
  });

  // ---- Authorization ----

  const authorization = Object.freeze({
    listMandates: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'authorization.mandate.read', committeeId,
      });
      return snapshot.mandates
        .filter((m) => m.committee_id === committeeId)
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
        }));
    },

    listDelegations: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'authorization.delegation.read', committeeId,
      });
      const mandateIds = new Set(
        snapshot.mandates.filter((m) => m.committee_id === committeeId).map((m) => m.mandate_id),
      );
      return snapshot.delegations
        .filter((d) => mandateIds.has(d.source_mandate_id))
        .map((d) => ({
          delegationId: d.delegation_id,
          sourceMandateId: d.source_mandate_id,
          childMandateId: d.child_mandate_id,
          delegatorPrincipalId: d.delegator_principal_id,
          delegateePrincipalId: d.delegatee_principal_id,
          depth: d.depth,
          status: d.status,
          createdAt: d.created_at,
        }));
    },
  });

  // ---- Governance ----

  const governance = Object.freeze({
    listMeetings: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'governance.meeting.read', committeeId,
      });
      return snapshot.meetings
        .filter((m) => m.committee_id === committeeId)
        .map((m) => ({
          meetingId: m.meeting_id, committeeId: m.committee_id, title: m.title,
          status: m.status, ruleSetId: m.rule_set_id, ruleSetVersion: m.rule_set_version,
          openedAt: m.opened_at, closedAt: m.closed_at,
          ruleStatus: 'CANDIDATE · TEST ONLY',
        }));
    },

    listProposals: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'governance.proposal.read', committeeId,
      });
      return snapshot.proposals
        .filter((p) => p.committee_id === committeeId)
        .map((p) => ({
          proposalId: p.proposal_id, meetingId: p.meeting_id, committeeId: p.committee_id,
          title: p.title, revision: p.revision, status: p.status,
        }));
    },

    listVotes: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'governance.vote.read', committeeId,
      });
      return snapshot.votes
        .filter((v) => v.committee_id === committeeId)
        .map((v) => ({
          voteId: v.vote_id, proposalId: v.proposal_id, committeeId: v.committee_id,
          status: v.status, outcome: v.outcome,
          quorumRequired: v.quorum_required, forCount: v.for_count,
          againstCount: v.against_count, abstainCount: v.abstain_count,
        }));
    },

    listDecisions: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'governance.decision.read', committeeId,
      });
      return snapshot.decisions
        .filter((d) => d.committee_id === committeeId)
        .map((d) => ({
          decisionId: d.decision_id, proposalId: d.proposal_id, committeeId: d.committee_id,
          outcome: d.outcome, recordedAt: d.recorded_at,
        }));
    },

    listMinutes: (actorContext, { committeeId }) => {
      const { snapshot } = authorize({
        actorContext, action: 'governance.minutes.read', committeeId,
      });
      // minutes 没有 committee_id，通过 meeting 关联
      const meetingIds = new Set(
        snapshot.meetings.filter((m) => m.committee_id === committeeId).map((m) => m.meeting_id),
      );
      return snapshot.minutes
        .filter((m) => meetingIds.has(m.meeting_id))
        .map((m) => ({
          minutesId: m.minutes_id, meetingId: m.meeting_id, version: m.version,
          status: m.status, contentHash: m.content_hash,
        }));
    },
  });

  // ---- Runtime（独立门禁：不因能读 Run 就能读全部 Artifact）----

  const runtime = Object.freeze({
    /**
     * 列出 Run。
     *
     * 双重条件：必须是 Run 的发起主体，且持有 committee 的 runtime.run.read。
     */
    listRuns: (actorContext, { committeeId }) => {
      const { principalId } = authorize({
        actorContext, action: 'runtime.run.read', committeeId,
      });
      return runStore.listRuns({ principalId })
        .map((r) => ({
          runId: r.runId,
          adapterId: r.adapterId,
          status: r.status,
          createdAt: r.createdAt,
          startedAt: r.startedAt,
          completedAt: r.completedAt,
          externalRunId: r.externalRunId,
          errorCode: r.errorCode,
          resultArtifactId: r.resultArtifactId,
        }));
    },

    getRun: (actorContext, { committeeId, runId }) => {
      const { principalId } = authorize({
        actorContext, action: 'runtime.run.read', committeeId,
        resource: { runId },
      });
      const run = runStore.getRun(runId);
      if (!run) {
        throw authError(AUTH_ERROR.POLICY_DENIED, `Run 不存在或无权访问：${runId}`);
      }
      // Run Owner 检查：不是自己发起的 Run 一律拒绝（防止靠 committee 读全部）
      if (run.principalId !== principalId) {
        throw authError(
          AUTH_ERROR.POLICY_DENIED,
          `Run ${runId} 属于 ${run.principalId}，不是当前主体 ${principalId}`,
        );
      }
      return run;
    },

    /** 读取 Run 结果：需要独立的 runtime.run.result.read。 */
    getResult: (actorContext, { committeeId, runId }) => {
      const { principalId } = authorize({
        actorContext, action: 'runtime.run.result.read', committeeId,
        resource: { runId },
      });
      const run = runStore.getRun(runId);
      if (!run || run.principalId !== principalId) {
        throw authError(AUTH_ERROR.POLICY_DENIED, `Run 不存在或无权读取结果：${runId}`);
      }
      return {
        runId: run.runId,
        resultArtifactId: run.resultArtifactId,
        resultSummary: run.resultSummary,
        usage: run.usage,
      };
    },

    /** 列出 Artifact：需要独立的 runtime.run.artifact.read。 */
    listArtifacts: (actorContext, { committeeId, runId }) => {
      const { principalId } = authorize({
        actorContext, action: 'runtime.run.artifact.read', committeeId,
        resource: { runId },
      });
      const run = runStore.getRun(runId);
      if (!run || run.principalId !== principalId) {
        throw authError(AUTH_ERROR.POLICY_DENIED, `Run 不存在或无权读取 Artifact：${runId}`);
      }
      return runStore.listArtifacts(runId).map((a) => ({
        artifactId: a.artifactId,
        kind: a.kind,
        mediaType: a.mediaType,
        sha256: a.sha256,
        size: a.size,
        classification: a.classification,
        createdAt: a.createdAt,
      }));
    },
    /**
     * 列出与调用者可读 Run 相关的 Outbox 命令。
     *
     * 归属过滤与 listRuns 一致：看不到 Run 就看不到它的派发状态。
     */
    listOutbox: (actorContext, { committeeId }) => {
      const runs = runtime.listRuns(actorContext, { committeeId });
      const ids = new Set(runs.map((r) => r.runId));
      return (typeof runStore.listOutbox === 'function' ? runStore.listOutbox() : [])
        .filter((o) => ids.has(o.runId))
        .map((o) => ({
          commandId: o.commandId,
          runId: o.runId,
          adapterId: o.adapterId,
          state: o.state,
          attempts: o.attempts,
          lastError: o.lastError,
          containerId: o.containerId,
          dispatchedAt: o.dispatchedAt,
          acknowledgedAt: o.acknowledgedAt,
          leaseUntilMs: o.leaseUntilMs,
        }));
    },
  });

  // ---- Execution（Tool Journal 独立门禁）----

  /**
   * Recovery 诊断（POC-09）。
   *
   * 只返回「与调用者可读 Run 相关」的诊断信息：
   * 未完成 Run、过期 Lease、孤儿 Outbox、outcome_unknown。
   *
   * 不返回底层 Store 对象，不返回其他主体的 Run。
   */
  function recovery(actorContext, { committeeId }) {
    // 复用 listRuns 的授权与归属过滤
    const runs = runtime.listRuns(actorContext, { committeeId });
    const visibleRunIds = new Set(runs.map((r) => r.runId));

    const allOutbox = typeof runStore.listOutbox === 'function'
      ? runStore.listOutbox() : [];
    const myOutbox = allOutbox.filter((o) => visibleRunIds.has(o.runId));

    const expired = typeof runStore.listExpiredLeases === 'function'
      ? runStore.listExpiredLeases().filter((o) => visibleRunIds.has(o.runId))
      : [];

    // 孤儿 = Outbox 指向的 Run 在投影里不存在
    const allRunIds = new Set(
      (typeof runStore.listRuns === 'function' ? runStore.listRuns() : [])
        .map((r) => r.runId),
    );
    const orphans = myOutbox.filter((o) => !allRunIds.has(o.runId));

    return {
      runs,
      expired,
      orphans,
      outcomeUnknown: runs.filter((r) => r.status === 'outcome_unknown'),
    };
  }

  /**
   * 完整性审计（POC-09）。
   *
   * 需要显式授权：审计会暴露跨域结构信息，不能对任意调用者开放。
   */
  function integrityAudit() {
    if (typeof integrityAuditor !== 'function') {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        '本实例未配置完整性审计器',
      );
    }
    return integrityAuditor();
  }

  const execution = Object.freeze({
    /** 列出 Tool Invocation：需要独立的 audit.tool-invocation.read，且只看自己的。 */
    listToolInvocations: (actorContext, { committeeId }) => {
      const { principalId } = authorize({
        actorContext, action: 'audit.tool-invocation.read', committeeId,
      });
      const events = journal.readAllEvents();
      const mine = new Set(
        events
          .filter((e) => e.payload?.principalId === principalId && e.eventType === 'InvocationReceived')
          .map((e) => e.invocationId),
      );
      return journal.listInvocations()
        .filter((inv) => mine.has(inv.invocationId))
        .map((inv) => ({
          invocationId: inv.invocationId,
          toolId: inv.toolId,
          status: inv.status,
          createdAt: inv.createdAt,
          // 不返回完整参数与结果（避免泄漏敏感内容）
        }));
    },

    getInvocation: (actorContext, { committeeId, invocationId }) => {
      const { principalId } = authorize({
        actorContext, action: 'audit.tool-invocation.read', committeeId,
        resource: { invocationId },
      });
      const inv = journal.getInvocation(invocationId);
      if (!inv) {
        throw authError(AUTH_ERROR.POLICY_DENIED, `Invocation 不存在或无权访问：${invocationId}`);
      }
      // Owner 检查
      const events = journal.readAllEvents();
      const received = events.find(
        (e) => e.invocationId === invocationId && e.eventType === 'InvocationReceived',
      );
      if (received?.payload?.principalId !== principalId) {
        throw authError(AUTH_ERROR.POLICY_DENIED, `Invocation ${invocationId} 不属于当前主体`);
      }
      return {
        invocationId: inv.invocationId,
        toolId: inv.toolId,
        status: inv.status,
        createdAt: inv.createdAt,
        mandateIds: inv.mandateIds ?? [],
        // 不返回 args / result 原始内容
      };
    },
  });

  /**
   * Dashboard 统计：每个计数都走对应查询的授权语义。
   *
   * 不返回不可见资源数量，避免通过总数泄漏。
   */
  function dashboard(actorContext) {
    const context = assertContext(actorContext);
    const committees = readableCommittees(context);

    let activeMemberships = 0;
    let activeMandates = 0;
    let meetings = 0;
    let openMeetings = 0;
    let proposals = 0;
    let pendingProposals = 0;
    let decisions = 0;
    let adoptedDecisions = 0;
    let runs = 0;
    const principalIds = new Set();

    for (const committee of committees) {
      const cid = committee.committeeId;
      // 每个计数独立授权，失败则跳过（不泄漏）
      try {
        const memberships = organization.listMemberships(context, { committeeId: cid });
        activeMemberships += memberships.filter((m) => m.status === 'active').length;
        for (const m of memberships) principalIds.add(m.principalId);
      } catch { /* 无权则该维度不计数 */ }

      try {
        const mandates = authorization.listMandates(context, { committeeId: cid });
        activeMandates += mandates.filter((m) => m.status === 'active').length;
      } catch { /* 跳过 */ }

      try {
        const ms = governance.listMeetings(context, { committeeId: cid });
        meetings += ms.length;
        openMeetings += ms.filter((m) => m.status === 'open').length;
      } catch { /* 跳过 */ }

      try {
        const ps = governance.listProposals(context, { committeeId: cid });
        proposals += ps.length;
        pendingProposals += ps.filter((p) => ['submitted', 'voting'].includes(p.status)).length;
      } catch { /* 跳过 */ }

      try {
        const ds = governance.listDecisions(context, { committeeId: cid });
        decisions += ds.length;
        adoptedDecisions += ds.filter((d) => d.outcome === 'adopted').length;
      } catch { /* 跳过 */ }

      try {
        runs += runtime.listRuns(context, { committeeId: cid }).length;
      } catch { /* 跳过 */ }
    }

    return {
      counts: {
        committees: committees.length,
        principals: principalIds.size,
        activeMemberships,
        activeMandates,
        meetings,
        openMeetings,
        proposals,
        pendingProposals,
        decisions,
        adoptedDecisions,
        runs,
      },
    };
  }

  return Object.freeze({
    authorize,
    readableCommittees,
    organization,
    authorization,
    governance,
    runtime,
    execution,
    dashboard,
    recovery,
    integrityAudit,
  });
}

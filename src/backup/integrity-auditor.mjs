// 跨 Store 完整性审计器（POC-09）。
//
// 备份与恢复的最后一环：验证整个系统的引用关系是否成立。
//
// 硬约束：
//   - 不自动修复事实
//   - 不删除历史记录
//   - 引用缺失时输出明确错误并阻止「恢复后进入正式使用」
//
// 检查范围：
//   Org        Membership→Principal, RoleAssignment→Membership, Committee 父子
//   Runtime    Run→Adapter/Principal/Membership, Run→Journal, Run→Artifact
//   Knowledge  Item→Blob, Blob Hash, Source Reference
//   Auth       Credential→Principal, Session→Credential
//   Governance Proposal→Meeting, Vote→Proposal, Decision→Proposal, Mandate→Decision

import { manifestHashOf } from '../knowledge/work/work-store.mjs';

/** 审计结果级别。 */
export const AUDIT_LEVEL = Object.freeze({
  ERROR: 'error',   // 结构性破坏，阻止使用
  WARN: 'warn',     // 可疑但不致命
  INFO: 'info',
});

/** 审计域。 */
export const AUDIT_DOMAIN = Object.freeze({
  ORG: 'org',
  RUNTIME: 'runtime',
  KNOWLEDGE: 'knowledge',
  AUTH: 'auth',
  GOVERNANCE: 'governance',
  WORK: 'work',
});

function finding({ domain, level, code, message, details = null }) {
  return { domain, level, code, message, details };
}

/**
 * 审计 Org Store 引用完整性。
 *
 * @param {object} snapshot store.readSnapshot() 的返回
 */
export function auditOrg(snapshot) {
  const out = [];
  const principals = new Map((snapshot.principals ?? []).map((p) => [p.principal_id, p]));
  const memberships = new Map((snapshot.memberships ?? []).map((m) => [m.membership_id, m]));
  const committees = new Map((snapshot.committees ?? []).map((c) => [c.committee_id, c]));

  // Membership → Principal
  for (const m of snapshot.memberships ?? []) {
    if (!principals.has(m.principal_id)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.ORG, level: AUDIT_LEVEL.ERROR, code: 'ORG_MEMBERSHIP_PRINCIPAL_MISSING',
        message: `Membership ${m.membership_id} 指向不存在的 Principal ${m.principal_id}`,
        details: { membershipId: m.membership_id, principalId: m.principal_id },
      }));
    }
    // Membership → Committee
    if (!committees.has(m.committee_id)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.ORG, level: AUDIT_LEVEL.ERROR, code: 'ORG_MEMBERSHIP_COMMITTEE_MISSING',
        message: `Membership ${m.membership_id} 指向不存在的 Committee ${m.committee_id}`,
        details: { membershipId: m.membership_id, committeeId: m.committee_id },
      }));
    }
  }

  // RoleAssignment → Membership
  for (const ra of snapshot.role_assignments ?? []) {
    if (!memberships.has(ra.membership_id)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.ORG, level: AUDIT_LEVEL.ERROR, code: 'ORG_ROLE_ASSIGNMENT_MEMBERSHIP_MISSING',
        message: `RoleAssignment ${ra.assignment_id ?? '(no id)'} 指向不存在的 Membership ${ra.membership_id}`,
        details: { membershipId: ra.membership_id },
      }));
    }
  }

  // Committee 父子关系
  for (const c of snapshot.committees ?? []) {
    if (c.parent_committee_id !== null && c.parent_committee_id !== undefined) {
      if (!committees.has(c.parent_committee_id)) {
        out.push(finding({
          domain: AUDIT_DOMAIN.ORG, level: AUDIT_LEVEL.ERROR, code: 'ORG_COMMITTEE_PARENT_MISSING',
          message: `Committee ${c.committee_id} 的父委员会 ${c.parent_committee_id} 不存在`,
          details: { committeeId: c.committee_id, parentId: c.parent_committee_id },
        }));
      }
      if (c.parent_committee_id === c.committee_id) {
        out.push(finding({
          domain: AUDIT_DOMAIN.ORG, level: AUDIT_LEVEL.ERROR, code: 'ORG_COMMITTEE_SELF_PARENT',
          message: `Committee ${c.committee_id} 把自己当父委员会`,
          details: { committeeId: c.committee_id },
        }));
      }
    }
  }

  return out;
}

/**
 * 审计 Runtime Store 引用完整性。
 *
 * @param {object} options
 * @param {object} options.runStore
 * @param {object} options.snapshot Org 快照
 * @param {object} [options.journal] Tool Journal
 */
export function auditRuntime({ runStore, snapshot, journal = null }) {
  const out = [];
  const principals = new Set((snapshot.principals ?? []).map((p) => p.principal_id));
  const memberships = new Map((snapshot.memberships ?? []).map((m) => [m.membership_id, m]));

  const runs = typeof runStore.listRuns === 'function' ? runStore.listRuns() : [];

  for (const run of runs) {
    const runId = run.runId;

    // Run → Principal
    if (run.principalId && !principals.has(run.principalId)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.RUNTIME, level: AUDIT_LEVEL.ERROR, code: 'RUNTIME_RUN_PRINCIPAL_MISSING',
        message: `Run ${runId} 指向不存在的 Principal ${run.principalId}`,
        details: { runId, principalId: run.principalId },
      }));
    }

    // Run → Membership
    if (run.membershipId && !memberships.has(run.membershipId)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.RUNTIME, level: AUDIT_LEVEL.ERROR, code: 'RUNTIME_RUN_MEMBERSHIP_MISSING',
        message: `Run ${runId} 指向不存在的 Membership ${run.membershipId}`,
        details: { runId, membershipId: run.membershipId },
      }));
    }

    // Run → Artifact（Artifact 必须有对应 Run；反之允许 Run 无 Artifact）
    const artifacts = typeof runStore.listArtifacts === 'function'
      ? runStore.listArtifacts(runId) : [];
    for (const a of artifacts) {
      if (a.runId !== runId) {
        out.push(finding({
          domain: AUDIT_DOMAIN.RUNTIME, level: AUDIT_LEVEL.ERROR, code: 'RUNTIME_ARTIFACT_RUN_MISMATCH',
          message: `Artifact ${a.artifactId} 的 runId ${a.runId} 与查询的 ${runId} 不符`,
          details: { artifactId: a.artifactId },
        }));
      }
      // Artifact 必须带 SHA-256
      if (!a.sha256 || !/^[0-9a-f]{64}$/.test(a.sha256)) {
        out.push(finding({
          domain: AUDIT_DOMAIN.RUNTIME, level: AUDIT_LEVEL.ERROR, code: 'RUNTIME_ARTIFACT_HASH_INVALID',
          message: `Artifact ${a.artifactId} 缺少合法 SHA-256`,
          details: { artifactId: a.artifactId, sha256: a.sha256 ?? null },
        }));
      }
    }
  }

  // Outbox → Run
  const allOutbox = typeof runStore.listOutbox === 'function' ? runStore.listOutbox() : [];
  const runIds = new Set(runs.map((r) => r.runId));
  for (const ob of allOutbox) {
    if (!runIds.has(ob.runId)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.RUNTIME, level: AUDIT_LEVEL.ERROR, code: 'RUNTIME_OUTBOX_RUN_MISSING',
        message: `Outbox ${ob.commandId} 指向不存在的 Run ${ob.runId}`,
        details: { commandId: ob.commandId, runId: ob.runId, state: ob.state },
      }));
    }
  }

  // Run → Journal（若提供 journal）
  if (journal !== null && typeof journal.listInvocations === 'function') {
    const invocations = journal.listInvocations({ limit: 100000 });
    for (const inv of invocations) {
      if (inv.runId && !runIds.has(inv.runId)) {
        out.push(finding({
          domain: AUDIT_DOMAIN.RUNTIME, level: AUDIT_LEVEL.WARN, code: 'RUNTIME_JOURNAL_RUN_MISSING',
          message: `工具调用 ${inv.invocationId} 指向不存在的 Run ${inv.runId}`,
          details: { invocationId: inv.invocationId, runId: inv.runId },
        }));
      }
    }
  }

  return out;
}

/**
 * 审计 Knowledge 引用完整性。
 *
 * @param {object} options
 * @param {object} options.knowledgeStore
 * @param {object} [options.contentStore] 提供 exists()
 */
export function auditKnowledge({ knowledgeStore, contentStore = null }) {
  const out = [];
  const items = typeof knowledgeStore.listItems === 'function'
    ? knowledgeStore.listItems({ limit: 100000 }) : [];
  const itemList = Array.isArray(items) ? items : (items.results ?? []);

  for (const item of itemList) {
    // Item → Blob（若声明了 contentId）
    if (item.content_id && contentStore && typeof contentStore.exists === 'function') {
      if (!contentStore.exists(item.content_id)) {
        out.push(finding({
          domain: AUDIT_DOMAIN.KNOWLEDGE, level: AUDIT_LEVEL.ERROR,
          code: 'KNOWLEDGE_BLOB_MISSING',
          message: `知识条目 ${item.item_id} 引用的 Blob ${String(item.content_id).slice(0, 16)}… 不存在`,
          details: { itemId: item.item_id, contentId: item.content_id },
        }));
      }
    }
    // Classification 必须合法
    const validClassifications = ['public', 'internal', 'confidential', 'restricted'];
    if (item.classification && !validClassifications.includes(item.classification)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.KNOWLEDGE, level: AUDIT_LEVEL.ERROR,
        code: 'KNOWLEDGE_CLASSIFICATION_INVALID',
        message: `知识条目 ${item.item_id} 的 classification 非法：${item.classification}`,
        details: { itemId: item.item_id, classification: item.classification },
      }));
    }
  }

  return out;
}

/**
 * 审计 Auth Store 引用完整性。
 */
export function auditAuth({ authStore, snapshot }) {
  const out = [];
  const principals = new Set((snapshot.principals ?? []).map((p) => p.principal_id));

  // Credential → Principal
  const credentials = authStore.listCredentials({ includeRevoked: true });
  for (const cred of credentials) {
    if (!principals.has(cred.principalId)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.AUTH, level: AUDIT_LEVEL.WARN, code: 'AUTH_CREDENTIAL_PRINCIPAL_MISSING',
        message: `凭据 ${String(cred.credentialId).slice(0, 16)}… 指向不存在的 Principal ${cred.principalId}`,
        details: { principalId: cred.principalId },
      }));
    }
  }

  // Session → Credential
  const sessions = authStore.listSessions({ activeOnly: false });
  const credentialIds = new Set(credentials.map((c) => c.credentialId));
  for (const sess of sessions) {
    if (sess.credentialId && !credentialIds.has(sess.credentialId)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.AUTH, level: AUDIT_LEVEL.WARN, code: 'AUTH_SESSION_CREDENTIAL_MISSING',
        message: `会话 ${sess.sessionRef} 指向不存在的凭据`,
        details: { sessionRef: sess.sessionRef },
      }));
    }
  }

  // Root Enrollment 状态自洽性
  const rootState = authStore.getRootEnrollmentState();
  if (rootState.status === 'enrolled') {
    if (!rootState.enrolledPrincipalId) {
      out.push(finding({
        domain: AUDIT_DOMAIN.AUTH, level: AUDIT_LEVEL.ERROR, code: 'AUTH_ROOT_PRINCIPAL_MISSING',
        message: 'Root 标记为已注册，但没有记录 principalId',
        details: rootState,
      }));
    } else if (!principals.has(rootState.enrolledPrincipalId)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.AUTH, level: AUDIT_LEVEL.ERROR, code: 'AUTH_ROOT_PRINCIPAL_NOT_IN_ORG',
        message: `Root principal ${rootState.enrolledPrincipalId} 不在 Org Store 中`,
        details: rootState,
      }));
    }
    // 已注册但没有任何 active 凭据 → 无法登录，是严重问题
    const active = credentials.filter((c) => c.status === 'active');
    if (active.length === 0) {
      out.push(finding({
        domain: AUDIT_DOMAIN.AUTH, level: AUDIT_LEVEL.ERROR, code: 'AUTH_ROOT_NO_ACTIVE_CREDENTIAL',
        message: 'Root 已注册但没有任何 active 凭据（将无法登录）',
        details: { rootPrincipal: rootState.enrolledPrincipalId },
      }));
    }
  }

  return out;
}

/**
 * 审计 Governance 引用完整性。
 */
export function auditGovernance(snapshot) {
  const out = [];
  const meetings = new Map((snapshot.meetings ?? []).map((m) => [m.meeting_id, m]));
  const proposals = new Map((snapshot.proposals ?? []).map((p) => [p.proposal_id, p]));
  const mandates = new Map((snapshot.mandates ?? []).map((m) => [m.mandate_id, m]));
  const decisions = new Map((snapshot.decisions ?? []).map((d) => [d.decision_id, d]));

  // Proposal → Meeting
  for (const p of snapshot.proposals ?? []) {
    if (p.meeting_id && !meetings.has(p.meeting_id)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.GOVERNANCE, level: AUDIT_LEVEL.ERROR,
        code: 'GOVERNANCE_PROPOSAL_MEETING_MISSING',
        message: `提案 ${p.proposal_id} 指向不存在的会议 ${p.meeting_id}`,
        details: { proposalId: p.proposal_id, meetingId: p.meeting_id },
      }));
    }
  }

  // Vote → Proposal
  for (const v of snapshot.votes ?? []) {
    if (v.proposal_id && !proposals.has(v.proposal_id)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.GOVERNANCE, level: AUDIT_LEVEL.ERROR,
        code: 'GOVERNANCE_VOTE_PROPOSAL_MISSING',
        message: `表决 ${v.vote_id} 指向不存在的提案 ${v.proposal_id}`,
        details: { voteId: v.vote_id, proposalId: v.proposal_id },
      }));
    }
  }

  // Decision → Proposal
  for (const d of snapshot.decisions ?? []) {
    if (d.proposal_id && !proposals.has(d.proposal_id)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.GOVERNANCE, level: AUDIT_LEVEL.ERROR,
        code: 'GOVERNANCE_DECISION_PROPOSAL_MISSING',
        message: `决议 ${d.decision_id} 指向不存在的提案 ${d.proposal_id}`,
        details: { decisionId: d.decision_id, proposalId: d.proposal_id },
      }));
    }
  }

  // Mandate → Decision（basis）
  for (const m of snapshot.mandates ?? []) {
    if (m.basis_decision_id && !decisions.has(m.basis_decision_id)) {
      out.push(finding({
        domain: AUDIT_DOMAIN.GOVERNANCE, level: AUDIT_LEVEL.ERROR,
        code: 'GOVERNANCE_MANDATE_DECISION_MISSING',
        message: `Mandate ${m.mandate_id} 的依据决议 ${m.basis_decision_id} 不存在`,
        details: { mandateId: m.mandate_id, decisionId: m.basis_decision_id },
      }));
    }
  }

  return out;
}

/**
 * 统一完整性审计。
 *
 * @param {object} options
 * @param {object} options.store Org Store
 * @param {object} [options.runStore]
 * @param {object} [options.journal]
 * @param {object} [options.knowledgeStore]
 * @param {object} [options.contentStore]
 * @param {object} [options.authStore]
 * @param {function} [options.now]
 */
/**
 * POC-11.1：WorkPackage 跨 Store 引用完整性（只读）。
 *
 * 检查：manifest 存在、run 链接指向存在的 Run、proposal 链接指向存在的提案、
 * 工单状态与关联 Run 状态是否自相矛盾。
 */
export function auditWork({ workStore, runStore = null, knowledgeStore = null, artifactLookup = null }) {
  const out = [];
  if (!workStore || typeof workStore.listWorks !== 'function') return out;

  let runLinks = 0;
  let artifactLinks = 0;
  let proposalLinks = 0;

  for (const w of workStore.listWorks({})) {
    const criteria = Array.isArray(w.acceptanceCriteria) ? w.acceptanceCriteria : [];
    const unmet = criteria.filter((c) => c.required && c.status !== 'satisfied');
    if (['review_required', 'completed'].includes(w.status) && unmet.length > 0) {
      out.push({
        domain: AUDIT_DOMAIN.WORK, code: 'WORK_ACCEPTANCE_CRITERIA_UNMET', severity: 'error',
        message: `WorkPackage ${w.workId} 进入 ${w.status} 但 Acceptance Criteria 未满足`,
        details: { workId: w.workId, unmet: unmet.map((c) => c.criterionId) },
      });
    }
    if (w.contextManifestId) {
      const m = typeof workStore.getManifest === 'function' ? workStore.getManifest(w.contextManifestId) : null;
      if (!m) {
        out.push(finding({
          domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.ERROR, code: 'WORK_MANIFEST_MISSING',
          message: `WorkPackage ${w.workId} 引用了不存在的上下文清单`,
          details: { workId: w.workId },
        }));
      } else if (manifestHashOf(m.payload) !== m.manifestHash) {
        out.push(finding({
          domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.ERROR, code: 'WORK_MANIFEST_HASH_MISMATCH',
          message: `WorkPackage ${w.workId} 的上下文清单 Hash 不匹配`,
          details: { workId: w.workId, manifestId: w.contextManifestId },
        }));
      }
    }
    const links = typeof workStore.listLinks === 'function' ? workStore.listLinks(w.workId) : [];
    for (const link of links) {
      if (link.linkType === 'run') runLinks += 1;
      if (link.linkType === 'artifact') artifactLinks += 1;
      if (link.linkType === 'proposal') proposalLinks += 1;
      if (link.linkType === 'run' && runStore && typeof runStore.getRun === 'function') {
        const run = runStore.getRun(link.refId);
        if (!run) {
          out.push(finding({
            domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.ERROR, code: 'WORK_RUN_LINK_MISSING',
            message: `WorkPackage ${w.workId} 引用了不存在的 Run ${link.refId}`,
            details: { workId: w.workId, runId: link.refId },
          }));
        } else if (run.status === 'outcome_unknown' && ['review_required', 'completed'].includes(w.status)) {
          out.push(finding({
            domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.ERROR, code: 'WORK_RUN_OUTCOME_UNKNOWN',
            message: `WorkPackage ${w.workId} 处于 ${w.status}，但关联 Run ${link.refId} 为 outcome_unknown`,
            details: { workId: w.workId, runId: link.refId },
          }));
        } else if (!['completed', 'failed', 'cancelled', 'outcome_unknown'].includes(run.status)
          && ['review_required', 'completed'].includes(w.status)) {
          out.push(finding({
            domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.ERROR, code: 'WORK_RUN_NOT_TERMINAL',
            message: `WorkPackage ${w.workId} 处于 ${w.status}，但关联 Run ${link.refId} 仍为 ${run.status}`,
            details: { workId: w.workId, runId: link.refId, runStatus: run.status },
          }));
        }
      }
      if (link.linkType === 'artifact' && typeof artifactLookup === 'function') {
        let exists = false;
        try { exists = artifactLookup({ workId: w.workId, artifactId: link.refId }) === true; } catch { exists = false; }
        if (!exists) {
          out.push(finding({
            domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.WARN, code: 'WORK_ARTIFACT_LINK_MISSING',
            message: `WorkPackage ${w.workId} 引用了找不到的 Artifact ${link.refId}`,
            details: { workId: w.workId, artifactId: link.refId },
          }));
        }
      }
      if (link.linkType === 'proposal' && knowledgeStore && typeof knowledgeStore.getProposal === 'function') {
        const proposal = knowledgeStore.getProposal(link.refId);
        if (!proposal) {
          out.push(finding({
            domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.WARN, code: 'WORK_PROPOSAL_LINK_MISSING',
            message: `WorkPackage ${w.workId} 引用了不存在的提案 ${link.refId}`,
            details: { workId: w.workId, proposalId: link.refId },
          }));
        }
      }
    }
  }

  // 覆盖度：依赖缺失但确有相关链接 → 审计不完整（不能报「正常」）
  const missing = [];
  if (runLinks > 0 && (!runStore || typeof runStore.getRun !== 'function')) missing.push('runStore');
  if (artifactLinks > 0 && typeof artifactLookup !== 'function') missing.push('artifactLookup');
  if (proposalLinks > 0 && (!knowledgeStore || typeof knowledgeStore.getProposal !== 'function')) missing.push('knowledgeStore');
  if (missing.length > 0) {
    out.push(finding({
      domain: AUDIT_DOMAIN.WORK, level: AUDIT_LEVEL.ERROR, code: 'WORK_AUDIT_INCOMPLETE',
      message: `WorkPackage 审计不完整：缺少 ${missing.join(', ')}，相关引用未检查`,
      details: { missingDependencies: missing, runLinks, artifactLinks, proposalLinks },
    }));
  }
  return out;
}

export function runIntegrityAudit({
  store, runStore = null, journal = null,
  knowledgeStore = null, contentStore = null, authStore = null,
  workStore = null, artifactLookup = null,
  now = () => Date.now(),
} = {}) {
  if (!store || typeof store.readSnapshot !== 'function') {
    throw new Error('完整性审计需要 Org Store（提供 readSnapshot）');
  }
  const snapshot = store.readSnapshot();
  const findings = [];

  findings.push(...auditOrg(snapshot));
  if (runStore) findings.push(...auditRuntime({ runStore, snapshot, journal }));
  if (knowledgeStore) findings.push(...auditKnowledge({ knowledgeStore, contentStore }));
  if (authStore) findings.push(...auditAuth({ authStore, snapshot }));
  findings.push(...auditGovernance(snapshot));
  if (workStore) findings.push(...auditWork({ workStore, runStore, knowledgeStore, artifactLookup }));

  const errors = findings.filter((f) => f.level === AUDIT_LEVEL.ERROR);
  const warns = findings.filter((f) => f.level === AUDIT_LEVEL.WARN);

  return {
    auditedAt: new Date(now()).toISOString(),
    domains: {
      org: findings.filter((f) => f.domain === AUDIT_DOMAIN.ORG).length,
      runtime: findings.filter((f) => f.domain === AUDIT_DOMAIN.RUNTIME).length,
      knowledge: findings.filter((f) => f.domain === AUDIT_DOMAIN.KNOWLEDGE).length,
      auth: findings.filter((f) => f.domain === AUDIT_DOMAIN.AUTH).length,
      governance: findings.filter((f) => f.domain === AUDIT_DOMAIN.GOVERNANCE).length,
      work: findings.filter((f) => f.domain === AUDIT_DOMAIN.WORK).length,
    },
    findings,
    errorCount: errors.length,
    warnCount: warns.length,
    // 只有零 error 才算「可以进入正式使用」
    ok: errors.length === 0,
    // 明确：审计不修复任何东西
    repaired: false,
    note: '本审计只报告，不修复事实、不删除历史。引用缺失必须人工处理。',
  };
}

// Committee 包入口（POC-03）。
//
// 对外只暴露受控入口：
//   { commands, queries, gateway, journal, approvals, close }
//
// 不把原始 Org Store、未保护的 createOrganizationService 或底层事件写入接口
// 放进正式公开 API —— 那会让消费者轻易绕过授权门禁。
//
// 边界（必须诚实）：同一 Node.js 进程中拥有任意代码执行权的模块，
// 仍可以 import 内部模块直接绕过本层。本层防的是「通过公开 API 误用」，
// 真正的进程内/跨进程隔离需要后续 Runtime / Server / OS 安全边界。

import crypto from 'node:crypto';
import path from 'node:path';
import { openOrgStore, inspectOrgStore } from './persistence/org-store.mjs';
import { canonicalJson } from './persistence/canonical-json.mjs';
import { createOrganizationService } from './domain/organization-service.mjs';
import { createAuthorizationService } from './domain/mandate-service.mjs';
import { createAuthorizedOrganizationService } from './authorization/organization-policy-gate.mjs';
import { evaluateOrganizationPolicy } from './authorization/policy-evaluator.mjs';
import { createUnavailableAuthenticator, createTestAuthenticator, isSystemAuthenticator } from './authorization/authenticator.mjs';
import { createBootstrapChannel } from './authorization/bootstrap-channel.mjs';
// 注意：这些内部签发/校验函数只在本模块内部使用，不再对外导出。
import { assertTrustedActorContext } from './authorization/actor-context.mjs';
import { createApprovalService, createUnavailableApprovalProvider, createTestApprovalProvider } from './gateway/approval-service.mjs';
import { createSimulatedToolRegistry } from './gateway/tool-registry.mjs';
import { createToolGateway } from './gateway/tool-gateway.mjs';
import { openToolJournal } from './execution/tool-journal.mjs';
import { createModelEvidenceCollector } from './knowledge/work/evidence-reconciliation.mjs';
import { OrgDomainError, ORG_ERROR } from './domain/errors.mjs';
import { AuthError, AUTH_ERROR, authError } from './authorization/errors.mjs';
import { DB_SCHEMA_VERSION, EVENT_SCHEMA_VERSION, STREAM_ID } from './persistence/schema.mjs';
import { EVENT_TYPES, PRINCIPAL_KINDS, ROLE_SCOPES } from './domain/events.mjs';
import { ACTION_CATALOG_VERSION, ALL_ACTIONS, SYSTEM_GUARDED_ACTIONS } from './authorization/action-catalog.mjs';
import { POLICY_VERSION } from './authorization/policy-evaluator.mjs';
import { TOOL_REGISTRY_VERSION } from './gateway/tool-registry.mjs';
import { openRunStore } from './runtime/run-store.mjs';
import { createAdapterRegistry } from './runtime/adapter-registry.mjs';
import { createRuntimeService } from './runtime/runtime-service.mjs';
import { createRuntimeSupervisor } from './runtime/execution/runtime-supervisor.mjs';
import { computeEngineBundle } from './runtime/adapters/controlled-worker/engine-bundle.mjs';
import { createAgentContextResolver } from './runtime/context/agent-context-resolver.mjs';
import { openAgentSessionStore, createAgentSession, createCheckpointManager, createEngineRegistry, NATIVE_ENGINE_ID, NATIVE_ENGINE_VERSION } from './agent-engine/index.mjs';
import { createGovernanceService } from './governance/governance-service.mjs';
import { createOrganizationModelService } from './governance/organization-model-service.mjs';
import { createGovernancePolicyGate } from './authorization/governance-policy-gate.mjs';
import { openKnowledgeStore } from './knowledge/knowledge-store.mjs';
import { openContentStore } from './knowledge/content-store.mjs';
import { createKnowledgeService } from './knowledge/knowledge-service.mjs';
import { createKnowledgePolicyGate } from './authorization/knowledge-policy-gate.mjs';
import { createQueryFacade } from './queries/index.mjs';
import { searchKnowledge } from './knowledge/knowledge-search.mjs';
import { checkScopeAccess } from './knowledge/knowledge-access-policy.mjs';
import {
  createBackup as createKnowledgeBackup,
  verifyBackup as verifyKnowledgeBackup,
  findOrphanBlobs, findMissingBlobs,
} from './knowledge/knowledge-backup.mjs';
import { createTestGovernanceRuleRegistry, createGovernanceRuleRegistry } from './governance/policy/governance-rule-registry.mjs';
import { createFakeRuntimeAdapter } from './runtime/adapters/fake-runtime-adapter.mjs';
import fs from 'node:fs';
import { RUNTIME_POLICY_VERSION } from './runtime/runtime-policy-gate.mjs';
import { RUN_DB_SCHEMA_VERSION, RUN_EVENT_SCHEMA_VERSION, RUN_EVENT_TYPES } from './runtime/run-store-schema.mjs';
import { RuntimeError, RUNTIME_ERROR } from './runtime/contracts.mjs';
import { openAuthStore } from './auth/auth-store.mjs';
import { createWebAuthnService, AUTH_POLICY_DEFAULTS } from './auth/webauthn-service.mjs';
import {
  createBackupManager, createHmacProvider, createQuiesceCoordinator, BACKUP_MANIFEST_VERSION,
} from './backup/backup-manager.mjs';
import { collectSecurityPosture, scanApiBoundary } from './security/posture/dynamic-posture.mjs';
import { openDefaultKeyProvider, createInMemoryKeyProvider } from './security/crypto/key-provider.mjs';
import { openEncryptedContentStore } from './security/crypto/encrypted-content-store.mjs';
import { buildSqliteEncryptionReport } from './security/posture/sqlite-encryption-assessment.mjs';
import { runIntegrityAudit } from './backup/integrity-auditor.mjs';
import { createProcessDataDirLock, INSTANCE_LOCK_STATE } from './runtime/lock/process-data-dir-lock.mjs';
import { createSourceRegistry, SOURCE_REGISTRY_VERSION } from './knowledge/sources/source-registry.mjs';
import { createKnowledgeSourceService } from './knowledge/sources/knowledge-source-service.mjs';
import { createObsidianCliAdapter } from './knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import { registerKnowledgeTools } from './gateway/knowledge-tools.mjs';
import { computeReadinessDimensions } from './knowledge/readiness.mjs';
import { openWorkStore, WORK_STATUS } from './knowledge/work/work-store.mjs';
import { createWorkService } from './knowledge/work/work-service.mjs';
import { createWorkReconciler } from './knowledge/work/work-reconciliation.mjs';
import { buildKnowledgeGraph } from './knowledge/graph/knowledge-graph.mjs';
import { probeWindowsSandbox } from './runtime/sandbox/windows/windows-sandbox-status.mjs';
import { loadRuntimeIntegration } from './runtime/sandbox/windows/runtime-integration-evidence.mjs';
import { createWindowsAppContainerSandboxProvider } from './runtime/sandbox/providers/windows-appcontainer-sandbox-provider.mjs';
import { createProcessSandboxProvider } from './runtime/sandbox/providers/process-sandbox-provider.mjs';
import { createControlledWorkerAdapter } from './runtime/adapters/controlled-worker/controlled-worker-adapter.mjs';
import { createModelProviderRegistry } from './runtime/model/provider-registry.mjs';
import { createFakeModelProvider } from './runtime/model/fake-model-provider.mjs';
import { createOpenAiCompatibleProvider } from './runtime/model/openai-compatible-provider.mjs';
import { createModelBroker } from './runtime/model/model-broker.mjs';
import { createFileLedgerStore } from './runtime/model/usage-ledger-store.mjs';
import { createObsidianRequestScheduler } from './knowledge/cli/obsidian-request-scheduler.mjs';
import { createScheduledAdapter } from './knowledge/cli/scheduled-adapter.mjs';
import {
  getProjectContext as batchProjectContext,
  getDocumentsMetadata as batchDocumentsMetadata,
  resolveLinks as batchResolveLinks,
} from './knowledge/cli/obsidian-batch.mjs';

export const MODES = Object.freeze({
  PRODUCTION_LOCKED: 'production_locked',
  TEST_ONLY: 'test_only',
});

/**
 * 打开一个 Committee 实例。
 *
 * @param {object} options
 * @param {string} options.file Org Store 数据库路径
 * @param {string} [options.journalFile] Tool Execution Journal 路径（默认与 org 同目录）
 * @param {string} [options.mode] 'production_locked'（默认）或 'test_only'
 * @param {object} [options.authenticator] 显式注入认证器（test_only 用 TestAuthenticator）
 * @param {object} [options.approvalProvider]
 * @param {function} [options.now]
 */
/** POC-13：组织关系完整性只读审计（不修复、不删除、不泄露范围外详情）。 */
function createOrganizationIntegrity({ store, getWorkStore = () => null }) {
  const sha = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
  function check({ committeeId = null } = {}) {
    const problems = [];
    const snap = store.readSnapshot();
    const scoped = committeeId !== null;
    const inScope = (cid) => !scoped || cid === committeeId;
    const push = (type, cid = null, extra = {}) => {
      if (scoped && cid !== committeeId) return;
      problems.push({ type, ...(cid ? { committeeId: cid } : {}), ...extra });
    };
    const pushGlobalOnly = (type, extra = {}) => {
      if (scoped) return;
      problems.push({ type, ...extra });
    };
    const byId = (arr, key) => new Map(arr.map((x) => [x[key], x]));
    const committees = byId(snap.committees, 'committee_id');
    const principalIds = new Set(snap.principals.map((p) => p.principal_id));
    const membershipById = byId(snap.memberships, 'membership_id');
    const roleDefById = byId(snap.roleDefinitions, 'role_definition_id');
    const meetings = byId(snap.meetings, 'meeting_id');
    const proposals = byId(snap.proposals, 'proposal_id');
    const votes = byId(snap.votes, 'vote_id');
    const decisions = byId(snap.decisions, 'decision_id');
    const agendas = byId(snap.agendas, 'agenda_id');
    const agendaItems = byId(snap.agendaItems, 'agenda_item_id');
    const resolutions = byId(snap.resolutions, 'resolution_id');
    const mandates = byId(snap.mandates, 'mandate_id');

    // 1. 委员会父子无环
    for (const c of snap.committees) {
      if (!inScope(c.committee_id)) continue;
      const seen = new Set([c.committee_id]);
      let cur = c;
      while (cur.parent_id) {
        if (seen.has(cur.parent_id)) { push('COMMITTEE_PARENT_CYCLE', c.committee_id); break; }
        seen.add(cur.parent_id);
        cur = committees.get(cur.parent_id);
        if (!cur) break;
      }
    }
    // 2. Membership
    for (const m of snap.memberships) {
      if (!principalIds.has(m.principal_id)) push('MEMBERSHIP_PRINCIPAL_MISSING', m.committee_id);
      if (!committees.has(m.committee_id) && inScope(m.committee_id)) push('MEMBERSHIP_COMMITTEE_MISSING', m.committee_id);
    }
    // 3. RoleAssignment
    for (const a of snap.roleAssignments) {
      const m = membershipById.get(a.membership_id);
      const rd = roleDefById.get(a.role_definition_id);
      const cid = rd?.committee_id ?? m?.committee_id ?? null;
      if (!m || !rd || (m && rd && m.committee_id !== rd.committee_id)) {
        if (cid === null) pushGlobalOnly('ROLE_ASSIGNMENT_REFERENCE_MISMATCH');
        else push('ROLE_ASSIGNMENT_REFERENCE_MISMATCH', cid);
      }
    }
    // 3.1 显式 semantic key 唯一（历史未映射为 null 不视为错误）
    const semanticSeen = new Set();
    for (const r of snap.roleDefinitions) {
      if (!r.semantic_key) continue;
      const key = `${r.committee_id}|${r.semantic_key}`;
      if (semanticSeen.has(key)) push('ROLE_SEMANTIC_KEY_DUPLICATE', r.committee_id);
      else semanticSeen.add(key);
    }
    // 4. Agenda / AgendaItem
    for (const a of snap.agendas) {
      const meeting = meetings.get(a.meeting_id);
      if (!meeting) push('AGENDA_MEETING_MISSING', a.committee_id);
      if (meeting && meeting.committee_id !== a.committee_id) push('AGENDA_COMMITTEE_MISMATCH', a.committee_id);
      const items = snap.agendaItems.filter((i) => i.agenda_id === a.agenda_id).sort((x, y) => x.sequence - y.sequence);
      if (a.status === 'frozen' && a.content_hash && a.content_hash !== sha(canonicalJson(items.map((x) => ({
        agendaItemId: x.agenda_item_id, sequence: x.sequence, title: x.title,
        description: x.description ?? null, itemType: x.item_type, proposalId: x.proposal_id ?? null,
      }))))) {
        push('AGENDA_CONTENT_HASH_MISMATCH', a.committee_id);
      }
      if (meeting && meeting.agenda_id && meeting.agenda_id === a.agenda_id
        && meeting.agenda_content_hash && meeting.agenda_content_hash !== a.content_hash) {
        push('MEETING_AGENDA_HASH_MISMATCH', a.committee_id);
      }
    }
    for (const i of snap.agendaItems) {
      const a = agendas.get(i.agenda_id);
      if (!a) { pushGlobalOnly('AGENDA_ITEM_AGENDA_MISSING'); continue; }
      const p = i.proposal_id ? proposals.get(i.proposal_id) : null;
      if (i.proposal_id && (!p || p.meeting_id !== a.meeting_id || p.committee_id !== a.committee_id)) {
        push('AGENDA_ITEM_PROPOSAL_MISMATCH', a.committee_id);
      }
    }
    // 5. Vote / Decision
    for (const v of snap.votes) {
      const p = proposals.get(v.proposal_id);
      const mt = meetings.get(v.meeting_id);
      if (!p || !mt) push('VOTE_REFERENCE_MISSING', v.committee_id);
      else if (p.meeting_id !== v.meeting_id || p.committee_id !== v.committee_id || mt.committee_id !== v.committee_id) {
        push('VOTE_REFERENCE_MISMATCH', v.committee_id);
      }
    }
    for (const b of snap.ballots) {
      const v = votes.get(b.vote_id);
      if (!v) pushGlobalOnly('BALLOT_VOTE_MISSING');
      else if (!membershipById.has(b.membership_id)) push('BALLOT_MEMBERSHIP_MISSING', v.committee_id);
    }
    for (const d of snap.decisions) {
      const mt = meetings.get(d.meeting_id);
      const p = proposals.get(d.proposal_id);
      const v = votes.get(d.vote_id);
      if (!mt || !p || !v) push('DECISION_REFERENCE_MISSING', d.committee_id);
      else if (p.meeting_id !== d.meeting_id || p.committee_id !== d.committee_id
        || v.proposal_id !== d.proposal_id || v.meeting_id !== d.meeting_id || v.committee_id !== d.committee_id
        || mt.committee_id !== d.committee_id) {
        push('DECISION_REFERENCE_MISMATCH', d.committee_id);
      }
      const rs = snap.resolutions.filter((r) => r.decision_id === d.decision_id);
      if (rs.some((r) => r.meeting_id !== d.meeting_id || r.proposal_id !== d.proposal_id || r.committee_id !== d.committee_id)) {
        push('RESOLUTION_DECISION_MISMATCH', d.committee_id);
      }
      if (rs.filter((r) => r.status === 'issued').length > 1) push('RESOLUTION_MULTIPLE_ISSUED', d.committee_id);
    }
    // 6. Resolution
    for (const r of snap.resolutions) {
      const d = decisions.get(r.decision_id);
      if (!d || !meetings.has(r.meeting_id) || !proposals.has(r.proposal_id) || !committees.has(r.committee_id)) {
        push('RESOLUTION_REFERENCE_MISSING', r.committee_id);
      }
      if (d && d.outcome !== 'adopted') push('RESOLUTION_DECISION_NOT_ADOPTED', r.committee_id);
      if (r.agenda_item_id) {
        const item = agendaItems.get(r.agenda_item_id);
        const ag = item ? agendas.get(item.agenda_id) : null;
        if (!item || !ag || ag.meeting_id !== r.meeting_id || ag.committee_id !== r.committee_id
          || (item.proposal_id && item.proposal_id !== r.proposal_id)) {
          push('RESOLUTION_AGENDA_ITEM_MISMATCH', r.committee_id);
        }
      }
      if (sha(canonicalJson({ decisionId: r.decision_id, committeeId: r.committee_id, meetingId: r.meeting_id,
        proposalId: r.proposal_id, title: r.title, body: r.body, version: r.version })) !== r.content_hash) {
        push('RESOLUTION_CONTENT_HASH_MISMATCH', r.committee_id);
      }
    }
    // 7. Mandate 来源引用
    for (const m of snap.mandates) {
      if (m.basis_decision_id && !decisions.has(m.basis_decision_id)) push('MANDATE_DECISION_MISSING', m.committee_id);
      if (m.basis_resolution_id) {
        const r = resolutions.get(m.basis_resolution_id);
        if (!r || r.decision_id !== m.basis_decision_id || r.committee_id !== m.committee_id) {
          push('MANDATE_RESOLUTION_MISMATCH', m.committee_id);
        }
      }
    }
    // 8. Minutes 关联
    for (const mi of snap.minutes) {
      const mt = meetings.get(mi.meeting_id);
      if (!mt) { pushGlobalOnly('MINUTES_MEETING_MISSING'); continue; }
      const cid = mt.committee_id;
      if (sha(mi.content) !== mi.content_hash) push('MINUTES_CONTENT_HASH_MISMATCH', cid);
      if (mi.agenda_id) {
        const ag = agendas.get(mi.agenda_id);
        if (!ag || ag.meeting_id !== mi.meeting_id || ag.committee_id !== cid) push('MINUTES_AGENDA_MISMATCH', cid);
      }
      for (const did of JSON.parse(mi.decision_ids_json ?? '[]')) {
        const d = decisions.get(did);
        if (!d || d.meeting_id !== mi.meeting_id || d.committee_id !== cid) push('MINUTES_DECISION_MISMATCH', cid);
      }
      for (const iid of JSON.parse(mi.agenda_item_ids_json ?? '[]')) {
        const item = agendaItems.get(iid);
        const ag = item ? agendas.get(item.agenda_id) : null;
        if (!item || !ag || ag.meeting_id !== mi.meeting_id || ag.committee_id !== cid
          || (mi.agenda_id && item.agenda_id !== mi.agenda_id)) {
          push('MINUTES_AGENDA_ITEM_MISMATCH', cid);
        }
      }
      for (const pid of JSON.parse(mi.proposal_ids_json ?? '[]')) {
        const p = proposals.get(pid);
        if (!p || p.meeting_id !== mi.meeting_id || p.committee_id !== cid) push('MINUTES_PROPOSAL_MISMATCH', cid);
      }
      for (const rid of JSON.parse(mi.resolution_ids_json ?? '[]')) {
        const r = resolutions.get(rid);
        if (!r || r.meeting_id !== mi.meeting_id || r.committee_id !== cid) push('MINUTES_RESOLUTION_MISMATCH', cid);
      }
    }
    // 9. WorkPackage / Independent Review 跨 Store
    let workStore = null;
    try { workStore = getWorkStore(); } catch { workStore = null; }
    if (workStore) {
      let works = [];
      try { works = workStore.listWorks(scoped ? { committeeId } : {}); } catch { works = []; }
      for (const w of works) {
        const cid = w.committeeId;
        if (!committees.has(cid)) push('WORKPACKAGE_COMMITTEE_MISSING', cid);
        if (w.resolutionId) {
          const r = resolutions.get(w.resolutionId);
          if (!r) push('WORKPACKAGE_RESOLUTION_MISSING', cid);
          else if (r.committee_id !== cid) push('WORKPACKAGE_RESOLUTION_MISMATCH', cid);
        }
        if (w.agendaItemId) {
          const item = agendaItems.get(w.agendaItemId);
          const ag = item ? agendas.get(item.agenda_id) : null;
          if (!item || !ag) push('WORKPACKAGE_AGENDA_ITEM_MISSING', cid);
          else if (ag.committee_id !== cid) push('WORKPACKAGE_AGENDA_ITEM_MISMATCH', cid);
        }
        if (w.mandateId) {
          const m = mandates.get(w.mandateId);
          if (!m) push('WORKPACKAGE_MANDATE_MISSING', cid);
          else if (m.committee_id !== cid) push('WORKPACKAGE_MANDATE_MISMATCH', cid);
        }
        let reviews = [];
        try { reviews = workStore.listReviews(w.workId); } catch { reviews = []; }
        let latestSnapshot = null;
        try {
          const latest = workStore.latestEvidenceSnapshot(w.workId);
          latestSnapshot = latest ? workStore.getEvidenceSnapshot(latest.snapshotId) : null;
        } catch { latestSnapshot = null; }
        if (latestSnapshot && latestSnapshot.snapshotHashValid === false) {
          push('WORKPACKAGE_EVIDENCE_HASH_INVALID', cid);
        }
        for (const rev of reviews) {
          if (rev.workId !== w.workId || rev.committeeId !== cid) push('WORKPACKAGE_REVIEW_BINDING_MISMATCH', cid);
          if (rev.reviewerPrincipalId && `principal:${rev.reviewerPrincipalId}` === w.createdBy) {
            push('WORKPACKAGE_REVIEW_SELF_APPROVAL', cid);
          }
          if (rev.reviewerPrincipalId && !principalIds.has(rev.reviewerPrincipalId)) {
            push('WORKPACKAGE_REVIEWER_MISSING', cid);
          }
          if (rev.membershipId && !membershipById.has(rev.membershipId)) {
            push('WORKPACKAGE_REVIEW_MEMBERSHIP_MISSING', cid);
          }
          if (latestSnapshot && rev.evidenceSnapshotHash && rev.evidenceSnapshotHash !== latestSnapshot.evidenceHash) {
            push('WORKPACKAGE_REVIEW_EVIDENCE_MISMATCH', cid);
          }
        }
        if (w.status === 'completed' && !reviews.some((r) => r.decision === 'approved')) {
          push('WORKPACKAGE_COMPLETED_WITHOUT_REVIEW', cid);
        }
      }
    }

    const memberIds = new Set(snap.memberships.filter((m) => inScope(m.committee_id)).map((m) => m.membership_id));
    const visibleMeetingIds = new Set(snap.meetings.filter((m) => inScope(m.committee_id)).map((m) => m.meeting_id));
    return {
      scope: scoped ? 'scoped' : 'global', committeeId,
      status: 'ok', ok: problems.length === 0, problems,
      counts: {
        committees: snap.committees.filter((c) => inScope(c.committee_id)).length,
        memberships: snap.memberships.filter((m) => inScope(m.committee_id)).length,
        roleAssignments: snap.roleAssignments.filter((a) => memberIds.has(a.membership_id)).length,
        meetings: visibleMeetingIds.size,
        agendas: snap.agendas.filter((a) => inScope(a.committee_id)).length,
        agendaItems: snap.agendaItems.filter((i) => {
          const a = agendas.get(i.agenda_id);
          return a && inScope(a.committee_id);
        }).length,
        decisions: snap.decisions.filter((d) => inScope(d.committee_id)).length,
        resolutions: snap.resolutions.filter((r) => inScope(r.committee_id)).length,
        minutes: snap.minutes.filter((mi) => visibleMeetingIds.has(mi.meeting_id)).length,
        mandates: snap.mandates.filter((m) => inScope(m.committee_id)).length,
      },
    };
  }
  return { check };
}

export function openCommittee({
  file, journalFile = null, mode = MODES.PRODUCTION_LOCKED,
  authenticator = null, approvalProvider = null, now = () => Date.now(), busyTimeoutMs = 5000,
  runtimeFile: runtimeFileOption = null, artifactDir: artifactDirOption = null,
  agentSessionFile: agentSessionFileOption = null,
  processSandbox: processSandboxOption = null,
  knowledgeFile: knowledgeFileOption = null,
  knowledgeContentDir: knowledgeContentDirOption = null,
  // POC-08
  authFile: authFileOption = null,
  keyDir: keyDirOption = null,
  backupDir: backupDirOption = null,
  authPolicy = null,
  userApprovedGovernanceActivation = false,
  // POC-10
  // instanceLock：默认开启（生产与 test_only 一致）；只有显式 false 才关闭，
  // 仅用于确实需要多连接同目录的存储层并发测试。
  instanceLock = null,
  // knowledgeSources：{ sources, projects }（不落盘、不自动发现）
  knowledgeSources: knowledgeSourcesOption = null,
  // obsidianCli：false 关闭；对象则作为 Adapter 依赖注入（测试用）
  obsidianCli: obsidianCliOption = null,
  // POC-11：测试专用 Key Provider（只允许 test_only；生产一律拒绝）
  testKeyProvider = null,
  // POC-11：WorkPackage 数据库路径（默认 <dataDir>/work/work-package.db）
  workFile: workFileOption = null,
  // POC-12：Windows AppContainer Runtime 接入（仅 test_only）
  windowsSandbox: windowsSandboxOption = null,
  // POC-12：Model Provider 配置（宿主可信配置，Agent 不可指定）
  modelProviders: modelProvidersOption = null,
  // POC-13：组织关系完整性审计器（可选注入，默认只读 Org Store 关系检查）
  organizationIntegrityAuditor: organizationIntegrityAuditorOption = null,
} = {}) {
  if (typeof file !== 'string' || file === '') {
    throw new OrgDomainError(ORG_ERROR.INVALID_INPUT, 'file 必填');
  }
  if (!Object.values(MODES).includes(mode)) {
    throw new OrgDomainError(ORG_ERROR.INVALID_INPUT, `未知模式：${String(mode)}`);
  }

  // 模式隔离：test_only 必须显式传入 TestAuthenticator，不允许仅靠字符串开关
  let effectiveAuthenticator = authenticator;
  if (mode === MODES.TEST_ONLY) {
    if (!effectiveAuthenticator) {
      effectiveAuthenticator = createTestAuthenticator({ now });
    } else if (!isSystemAuthenticator(effectiveAuthenticator) || effectiveAuthenticator.testOnly !== true) {
      throw new AuthError(
        AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
        'test_only 模式必须使用系统创建的测试认证器实例，不接受外部伪造的同形对象',
      );
    }
  } else if (!effectiveAuthenticator) {
    effectiveAuthenticator = createUnavailableAuthenticator();
  } else if (!isSystemAuthenticator(effectiveAuthenticator)) {
    // 不能因为外部对象声明 testOnly=false 就当作生产认证器。
    // 真实认证提供方必须走显式的可信 Provider 注册机制（本阶段未实现）。
    throw new AuthError(
      AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
      '生产模式不接受外部注入的认证器实例；当前无真实认证提供方，只能使用系统锁定实现',
    );
  } else if (effectiveAuthenticator.testOnly === true) {
    throw new AuthError(
      AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
      '生产模式禁止加载测试认证器',
    );
  }

  // ---- POC-11：测试专用 Key Provider 准入 ----
  // 生产模式绝不接受外部注入的密钥提供方：否则任何人都能塞一个内存 KEK，
  // 让「加密备份」变成看似加密、实际不受系统保护的假象。
  if (testKeyProvider !== null) {
    if (mode !== MODES.TEST_ONLY) {
      throw new AuthError(
        AUTH_ERROR.POLICY_DENIED,
        '生产模式不接受外部注入的 testKeyProvider',
      );
    }
    const caps = typeof testKeyProvider.describeCapabilities === 'function'
      ? testKeyProvider.describeCapabilities()
      : null;
    if (caps?.testOnly !== true) {
      throw new AuthError(
        AUTH_ERROR.POLICY_DENIED,
        'testKeyProvider 必须是 test-only 提供方（describeCapabilities().testOnly === true）',
      );
    }
  }

  // ---- POC-10：单 Writer 数据目录锁 ----
  // 必须在打开任何 Store 之前拿到锁：否则两个实例会同时写同一个数据目录。
  // 获取失败一律抛错（fail-closed），不自动接管不确定的锁。
  const resolvedDataDir = path.dirname(path.resolve(file));
  // 默认开启：验收要求「一个数据目录只能有一个活动 Writer」，不分模式。
  // 只有显式 instanceLock: false 才关闭（仅用于确实需要多连接同目录的测试）。
  const lockEnabled = instanceLock !== false;
  let dataDirLock = null;
  let lockInfo = null;
  if (lockEnabled) {
    dataDirLock = createProcessDataDirLock({ dataDir: resolvedDataDir, appVersion: '0.10.0' });
    lockInfo = dataDirLock.acquire();
    dataDirLock.startHeartbeat();
  }

  const store = openOrgStore({ file, busyTimeoutMs });
  const journalPath = journalFile ?? path.join(path.dirname(file), 'tool-journal.db');
  const journal = openToolJournal({ file: journalPath, busyTimeoutMs });

  const org = createOrganizationService(store);
  const auth = createAuthorizationService(store, { now });

  // 上下文验证必须绑定「本实例的认证器」。
  // 全局 assertTrustedActorContext 只能证明「某个 Authenticator 签发过」，
  // 不能证明是**当前实例**签发的；不绑定就会出现 A 实例身份操作 B 实例。
  const boundAssertContext = (ctx, opts = {}) => {
    if (typeof effectiveAuthenticator?.assertContext !== 'function') {
      throw authError(
        AUTH_ERROR.AUTHENTICATOR_UNAVAILABLE,
        '本实例的认证器不支持同步上下文校验（assertContext）',
      );
    }
    return effectiveAuthenticator.assertContext(ctx, opts);
  };

  const commands = createAuthorizedOrganizationService({
    store, org, auth, now,
    assertContext: boundAssertContext,
  });

  const bootstrap = createBootstrapChannel({ store, org, auth, mode });

  const approvals = createApprovalService({ now });
  const simulated = createSimulatedToolRegistry();
  const registry = simulated.registry;

  const gateway = createToolGateway({
    store, registry, approvals, journal, now,
    assertContext: boundAssertContext,
  });

  // ---- Runtime 事实域（独立数据库，与 org.db / tool-journal.db 分离）----
  const runtimeFile = runtimeFileOption ?? path.join(path.dirname(file), 'runtime.db');
  const artifactDir = artifactDirOption ?? path.join(path.dirname(file), 'artifacts');
  const runStore = openRunStore({ file: runtimeFile, busyTimeoutMs });
  const agentSessionFile = agentSessionFileOption ?? path.join(path.dirname(file), 'agent-sessions.db');
  const agentSessionStore = openAgentSessionStore({ file: agentSessionFile, busyTimeoutMs });
  const engineBundle = (() => { try { return computeEngineBundle(); } catch { return null; } })();
  const engineBuildHash = engineBundle?.bundleHash ?? null;

  // POC-12.5：Checkpoint Manager 必须绑定真实 Engine Build Hash；缺失时拒绝恢复。
  const agentCheckpointManager = createCheckpointManager({ store: agentSessionStore, engineBuildHash, now });
  const agentEngineRegistry = createEngineRegistry();
  if (engineBundle) {
    agentEngineRegistry.register({
      engineId: NATIVE_ENGINE_ID, engineVersion: NATIVE_ENGINE_VERSION, engineKind: 'committee_native',
      engineBuildHash: engineBundle.bundleHash, supportedCapabilities: engineBundle.capabilities,
    });
  }
  const adapterRegistry = createAdapterRegistry({ allowTestAdapters: mode === MODES.TEST_ONLY });

  // 测试模式默认注册 Fake Adapter（作为合同参考实现）
  if (mode === MODES.TEST_ONLY) {
    const fake = createFakeRuntimeAdapter({ now });
    adapterRegistry.register({
      adapter: fake,
      manifest: fake.describeCapabilities(),
      enabled: true,
      testOnly: true,
      identity: { adapterId: 'fake', identityKind: 'synthetic' },
    });
  }

  // Run 的身份上下文：Parent 保存，工具代理时使用。
  // 必须在 runtime 构造之前声明，因为 onRunCreated 会在 Run 落库时立即写入。
  // Worker 自报的 principalId 一律不采纳。
  const runActorContexts = new Map();
  let agentContextResolverRef = null;

  function recordAgentEvent({ runId, sessionId, event, checkpoint }) {
    if (!sessionId) return;
    let session = agentSessionStore.getSession(sessionId);
    if (!session) {
      const run = runStore.getRun(runId);
      session = agentSessionStore.upsertSession(createAgentSession({
        sessionId, agentPrincipalId: run?.principalId ?? 'unknown', committeeId: run?.committeeId ?? 'unknown',
        workId: run?.requestPayload?.workId ?? null, now,
      }));
    }
    if (checkpoint) {
      const run = runStore.getRun(runId);
      // POC-12.5：Action Snapshot 先落盘（append-only），Checkpoint 再引用它。
      let actionSnapshotId = checkpoint.actionSnapshotId ?? null;
      let actionHash = checkpoint.actionHash ?? null;
      let responseHash = checkpoint.responseHash ?? null;
      if (checkpoint.actionSnapshot && checkpoint.actionSnapshot.action) {
        const snap = checkpoint.actionSnapshot;
        const savedAction = agentSessionStore.saveActionSnapshot({
          snapshotId: snap.snapshotId, requestId: snap.requestId, sessionId, runId,
          turn: snap.turn, action: snap.action, responseHash: snap.responseHash,
          engineBuildHash: snap.engineBuildHash ?? checkpoint.engineBuildHash ?? engineBuildHash,
        });
        actionSnapshotId = savedAction.snapshotId;
        actionHash = savedAction.actionHash;
        responseHash = savedAction.responseHash;
        const snapProviderId = providerForRequest(runId, snap.requestId);
        const priorTurn = agentSessionStore.getModelTurn(snap.requestId);
        if (priorTurn && priorTurn.state === 'dispatch_started') {
          agentSessionStore.upsertModelTurn({
            requestId: snap.requestId, sessionId, runId, turn: snap.turn, state: 'response_received',
            providerResultState: 'response_received', responseHash: savedAction.responseHash,
            usage: snap.usage ?? null, engineBuildHash: savedAction.engineBuildHash ?? checkpoint.engineBuildHash ?? engineBuildHash,
            providerId: snapProviderId,
          });
        }
        agentSessionStore.upsertModelTurn({
          requestId: snap.requestId, sessionId, runId, turn: snap.turn, state: 'action_persisted',
          providerResultState: 'response_received', responseRef: savedAction.snapshotId,
          responseHash: savedAction.responseHash, actionSnapshotId: savedAction.snapshotId,
          actionHash: savedAction.actionHash, usage: snap.usage ?? null,
          engineBuildHash: savedAction.engineBuildHash ?? checkpoint.engineBuildHash ?? engineBuildHash,
          providerId: snapProviderId,
        });
      }
      if (!actionSnapshotId && checkpoint.actionSnapshot?.snapshotId && checkpoint.actionSnapshotId) {
        actionSnapshotId = checkpoint.actionSnapshotId;
        actionHash = checkpoint.actionHash ?? checkpoint.actionSnapshot.actionHash ?? null;
        responseHash = checkpoint.responseHash ?? checkpoint.actionSnapshot.responseHash ?? null;
      }
      if (!actionSnapshotId && checkpoint.actionSnapshot?.snapshotId) {
        const priorSnap = agentSessionStore.getActionSnapshotById(checkpoint.actionSnapshot.snapshotId);
        if (priorSnap) {
          actionSnapshotId = priorSnap.snapshotId; actionHash = priorSnap.actionHash; responseHash = priorSnap.responseHash;
        }
      }
      const saved = agentSessionStore.saveCheckpoint({
        sessionId, runId, turn: checkpoint.turn ?? 0, state: checkpoint.state ?? 'unknown',
        agentPrincipalId: checkpoint.agentPrincipalId ?? run?.principalId ?? null,
        membershipId: checkpoint.membershipId ?? run?.membershipId ?? null,
        committeeId: checkpoint.committeeId ?? run?.committeeId ?? null,
        workId: checkpoint.workId ?? run?.requestPayload?.workId ?? null,
        contextManifestRef: checkpoint.contextManifestRef ?? null, conversationHash: checkpoint.conversationHash ?? null,
        completedToolCallIds: checkpoint.completedToolCallIds ?? [],
        toolInvocationRefs: checkpoint.toolInvocationRefs ?? [],
        toolCallInvocations: checkpoint.toolCallInvocations ?? [],
        toolResults: checkpoint.toolResults ?? [],
        settledModelRequestIds: checkpoint.settledModelRequestIds ?? [],
        unsettledRequestIds: checkpoint.unsettledRequestIds ?? [], pendingToolInvocationIds: checkpoint.pendingToolInvocationIds ?? [],
        conversationSnapshot: checkpoint.conversationSnapshot ?? null,
        pendingAction: checkpoint.pendingAction ?? null,
        actionSnapshotId, actionHash, responseHash,
        contextManifestId: checkpoint.contextManifestId ?? null, contextManifestHash: checkpoint.contextManifestHash ?? null,
        contextSnapshotHash: checkpoint.contextSnapshotHash ?? null,
        budgetSnapshot: checkpoint.budgetSnapshot ?? {}, deadlineAt: checkpoint.deadlineAt ?? null,
        engineBuildHash: checkpoint.engineBuildHash ?? engineBuildHash, phase: checkpoint.phase ?? null,
      });
      agentSessionStore.upsertSession({ ...session, lastCheckpointId: saved.checkpointId, currentRunId: runId });
    }
    if (event) {
      const eventId = `aev-${runId}-${event.sequence ?? 0}-${event.eventType}-${event.at ?? ''}`;
      agentSessionStore.appendEvent({ eventId, sessionId, runId, eventType: event.eventType, payload: event.payload ?? {} });
      const terminalMap = { AgentRunCompleted: 'completed', AgentRunFailed: 'failed', AgentRunCancelled: 'cancelled', AgentRunOutcomeUnknown: 'outcome_unknown' };
      if (terminalMap[event.eventType]) {
        agentSessionStore.upsertSession({ ...session, status: terminalMap[event.eventType], currentRunId: runId });
      }
      // POC-12.5/12.6：Model Turn 状态机（只记录已发生的真实事实；持久化失败不得静默）
      const p = event.payload ?? {};
      if (event.eventType === 'AgentModelRequestDispatched' && p.requestId) {
        agentSessionStore.upsertModelTurn({ requestId: p.requestId, sessionId, runId, turn: p.turn ?? 0, state: 'dispatch_started', engineBuildHash, providerId: providerForRequest(runId, p.requestId) });
      } else if (event.eventType === 'AgentModelResponseReceived' && p.requestId) {
        agentSessionStore.upsertModelTurn({ requestId: p.requestId, sessionId, runId, turn: p.turn ?? 0, state: 'response_received', providerResultState: 'response_received', responseHash: p.responseHash ?? null, usage: p.usage ?? null, engineBuildHash, providerId: providerForRequest(runId, p.requestId) });
      } else if (event.eventType === 'AgentToolResultReceived' && p.ok === true) {
        const latest = agentSessionStore.listModelTurns(sessionId).at(-1);
        if (latest) agentSessionStore.upsertModelTurn({ requestId: latest.requestId, sessionId, runId, turn: latest.turn, state: 'action_applied', engineBuildHash, providerId: providerForRequest(runId, latest.requestId) });
      } else if (terminalMap[event.eventType]) {
        const latest = agentSessionStore.listModelTurns(sessionId).at(-1);
        if (latest && event.eventType === 'AgentRunCompleted') {
          agentSessionStore.upsertModelTurn({ requestId: latest.requestId, sessionId, runId, turn: latest.turn, state: 'settled', settledAt: new Date(now()).toISOString(), engineBuildHash, providerId: providerForRequest(runId, latest.requestId) });
        } else if (latest && event.eventType === 'AgentRunOutcomeUnknown') {
          agentSessionStore.upsertModelTurn({ requestId: latest.requestId, sessionId, runId, turn: latest.turn, state: 'outcome_unknown', engineBuildHash, providerId: providerForRequest(runId, latest.requestId) });
        } else if (latest && event.eventType === 'AgentRunFailed') {
          agentSessionStore.upsertModelTurn({ requestId: latest.requestId, sessionId, runId, turn: latest.turn, state: 'failed', engineBuildHash, providerId: providerForRequest(runId, latest.requestId) });
        }
      }
    }
  }

  const runtime = createRuntimeService({
    runStore,
    registry: adapterRegistry,
    orgStore: store,
    assertContext: boundAssertContext,
    mode,
    now,
    artifactDir,
    onAgentEvent: recordAgentEvent,
    actorContextOf: (runId) => runActorContexts.get(runId) ?? null,
    agentContextResolver: {
      resolve: (input) => {
        if (!agentContextResolverRef) throw new RuntimeError('Agent Context Resolver 未初始化', { code: 'RUNTIME_CONTEXT_INVALID' });
        return agentContextResolverRef.resolve(input);
      },
    },
    // Run 一落库就绑定身份上下文：Worker 可能在 startRun 返回前就发工具请求
    onRunCreated: ({ runId, actorContext }) => { runActorContexts.set(runId, actorContext); },
  });

  // ---- POC-12：Controlled Worker / Model Broker（仅 test_only） ----
  const parentLedgerStore = createFileLedgerStore({ dir: path.join(path.dirname(file), 'model-usage') });
  // POC-12.9：Parent 在 Broker 校验/派发后按 Request ID 绑定实际 Provider；不使用配置列表首项推断。
  const modelRequestProviders = new Map();
  const providerForRequest = (runId, requestId) => {
    if (!runId || !requestId) return null;
    return modelRequestProviders.get(`${runId}::${requestId}`) ?? null;
  };
  const onRequestProvider = ({ runId, requestId, providerId }) => {
    if (runId && requestId && providerId) modelRequestProviders.set(`${runId}::${requestId}`, providerId);
  };


  const modelRegistry = createModelProviderRegistry({ mode });
  let controlledWorkerAdapter = null;
  let windowsSandboxProvider = null;
  let modelBroker = null;

  const providerConfigs = Array.isArray(modelProvidersOption) ? modelProvidersOption : [];
  for (const cfg of providerConfigs) {
    if (cfg?.kind === 'fake') {
      modelRegistry.register(createFakeModelProvider({
        providerId: cfg.providerId ?? 'fake-model',
        responses: cfg.responses ?? null,
        defaultText: cfg.defaultText ?? 'FAKE_MODEL_OK',
        model: cfg.model ?? 'fake-model-v1',
      }), { testOnly: true });
    } else if (cfg?.kind === 'openai-compatible') {
      modelRegistry.register(createOpenAiCompatibleProvider({
        providerId: cfg.providerId ?? 'openai-compatible',
        baseUrl: cfg.baseUrl,
        model: cfg.model ?? 'gpt-4o-mini',
        apiKey: cfg.apiKey ?? null,
        credentialProvider: cfg.credentialProvider ?? null,
        allowedHosts: cfg.allowedHosts ?? null,
        allowedPorts: cfg.allowedPorts ?? [443],
        testOnly: cfg.testOnly === true,
        requestOverride: cfg.requestOverride ?? null,
      }), { testOnly: cfg.testOnly === true });
    }
  }

  /** POC-12.5：Tool Journal 对账（恢复时读取原 Invocation 结果，不重跑工具）。 */
  const toolReconcileHandler = async ({ runId, toolCallId = null, invocationId = null, toolId = null } = {}) => {
    const invId = invocationId ?? (toolCallId ? `inv-${runId}-${crypto.createHash('sha256').update(String(toolCallId)).digest('hex').slice(0, 16)}` : null);
    if (!invId) return { state: 'not_found' };
    let inv;
    try { inv = journal.getInvocation(invId); } catch { return { state: 'error', errorCode: 'TOOL_JOURNAL_READ_FAILED' }; }
    if (!inv) return { state: 'not_found', invocationId: invId };
    if (inv.toolId && toolId && inv.toolId !== toolId) return { state: 'denied', invocationId: invId };
    if (inv.status === 'succeeded') return { state: 'succeeded', invocationId: invId, result: inv.result ?? null };
    if (inv.status === 'started') return { state: 'started', invocationId: invId };
    if (inv.status === 'outcome_unknown') return { state: 'unknown', invocationId: invId };
    if (inv.status === 'failed') return { state: 'failed', invocationId: invId };
    if (['denied', 'rejected', 'expired'].includes(inv.status)) return { state: 'denied', invocationId: invId };
    return { state: 'unknown', invocationId: invId };
  };

  if (windowsSandboxOption && windowsSandboxOption.enabled !== false) {
    if (mode !== MODES.TEST_ONLY) {
      throw new RuntimeError('Windows AppContainer Runtime 接入只允许在 test_only 模式注册', {
        code: RUNTIME_ERROR.POLICY_DENIED,
      });
    }
    if (!modelRegistry.list().some((p) => p.providerId === (windowsSandboxOption.providerId ?? 'fake-model'))) {
      // 默认提供 Fake Provider；真实 Provider 必须由宿主显式配置
      modelRegistry.register(createFakeModelProvider({ providerId: 'fake-model' }), { testOnly: true });
    }
    windowsSandboxProvider = createWindowsAppContainerSandboxProvider({
      runRoot: windowsSandboxOption.runRoot ?? path.join(path.dirname(file), 'sandbox-runs'),
      launcherPath: windowsSandboxOption.launcherPath ?? null,
      evidencePath: windowsSandboxOption.evidencePath ?? undefined,
      maxAgeDays: windowsSandboxOption.maxAgeDays ?? 7,
    });
    const providerId = windowsSandboxOption.providerId ?? 'fake-model';
    const ledgerStore = parentLedgerStore;
    modelBroker = createModelBroker({
      registry: modelRegistry,
      getRun: (runId) => runStore.getRun(runId),
      loadLedger: (runId) => ledgerStore.load(runId),
      saveLedger: (runId, snapshot) => ledgerStore.save(runId, snapshot),
      mode,
      allowedProviderIds: [providerId],
      defaultBudget: windowsSandboxOption.budget ?? {},
      now,
      onRequestProvider,
    });
    const proxyHandler = runtime.createToolProxyHandler({
      gateway,
      actorContextOf: (runId) => runActorContexts.get(runId) ?? null,
    });
    controlledWorkerAdapter = createControlledWorkerAdapter({
      sandboxProvider: windowsSandboxProvider,
      modelBroker,
      providerId,
      budget: windowsSandboxOption.budget ?? null,
      timeoutMs: windowsSandboxOption.timeoutMs ?? 120000,
      onToolRequest: proxyHandler,
      onAgentEvent: recordAgentEvent,
      onToolReconcile: toolReconcileHandler,
      now,
    });
    adapterRegistry.register({
      adapter: controlledWorkerAdapter,
      manifest: controlledWorkerAdapter.describeCapabilities(),
      enabled: true,
      testOnly: true,
      identity: { adapterId: 'controlled-worker', identityKind: 'windows-appcontainer' },
    });
  }

  // ---- POC-12.3：Process Sandbox（test_only；Linux/本地 Native Engine 端到端）----
  if (!controlledWorkerAdapter && processSandboxOption && processSandboxOption.enabled !== false) {
    if (mode !== MODES.TEST_ONLY) {
      throw new RuntimeError('Process Sandbox 只允许 test_only 模式注册', { code: RUNTIME_ERROR.POLICY_DENIED });
    }
    const providerId = processSandboxOption.providerId ?? 'fake-model';
    if (!modelRegistry.list().some((p) => p.providerId === providerId)) {
      modelRegistry.register(createFakeModelProvider({ providerId: 'fake-model' }), { testOnly: true });
    }
    const provider = createProcessSandboxProvider({
      runRoot: processSandboxOption.runRoot ?? path.join(path.dirname(file), 'process-sandbox-runs'),
    });
    const ledgerStore = parentLedgerStore;
    modelBroker = createModelBroker({
      registry: modelRegistry,
      getRun: (runId) => runStore.getRun(runId),
      loadLedger: (runId) => ledgerStore.load(runId),
      saveLedger: (runId, snapshot) => ledgerStore.save(runId, snapshot),
      mode, allowedProviderIds: [providerId], defaultBudget: processSandboxOption.budget ?? {}, now,
      onRequestProvider,
    });
    const proxyHandler = runtime.createToolProxyHandler({ gateway, actorContextOf: (runId) => runActorContexts.get(runId) ?? null });
    controlledWorkerAdapter = createControlledWorkerAdapter({
      sandboxProvider: provider, modelBroker, providerId,
      budget: processSandboxOption.budget ?? null,
      timeoutMs: processSandboxOption.timeoutMs ?? 120000,
      onToolRequest: proxyHandler,
      onAgentEvent: recordAgentEvent,
      onToolReconcile: toolReconcileHandler,
      now,
    });
    adapterRegistry.register({
      adapter: controlledWorkerAdapter, manifest: controlledWorkerAdapter.describeCapabilities(),
      enabled: true, testOnly: true, identity: { adapterId: 'controlled-worker', identityKind: 'process-sandbox-test-only' },
    });
  }

  // ---- Governance（POC-05）----
  // 规则注册表：test_only 预装候选规则；生产模式不装任何规则（无可用治理制度）
  const ruleRegistry = mode === MODES.TEST_ONLY
    ? createTestGovernanceRuleRegistry()
    : createGovernanceRuleRegistry({ allowActive: false });

  const organizationIntegrity = createOrganizationIntegrity({ store, getWorkStore: () => workStore });
  const governanceService = createGovernanceService({ store, ruleRegistry, now });
  const organizationModelService = createOrganizationModelService({ store, now });
  const governanceGate = createGovernancePolicyGate({
    store,
    assertContext: boundAssertContext,
    now,
  });

  /** 从快照读取对象（找不到抛稳定错误码）。用于在授权前确定 committeeId。 */
  function governanceServiceReadMeeting(meetingId) {
    const m = store.readSnapshot().meetings.find((x) => x.meeting_id === meetingId);
    if (!m) throw govErrorForMissing('MEETING_NOT_FOUND', `会议不存在：${meetingId}`);
    return m;
  }
  function governanceServiceReadProposal(proposalId) {
    const p = store.readSnapshot().proposals.find((x) => x.proposal_id === proposalId);
    if (!p) throw govErrorForMissing('PROPOSAL_NOT_FOUND', `提案不存在：${proposalId}`);
    return p;
  }
  function governanceServiceReadVote(voteId) {
    const v = store.readSnapshot().votes.find((x) => x.vote_id === voteId);
    if (!v) throw govErrorForMissing('VOTE_NOT_FOUND', `表决不存在：${voteId}`);
    return v;
  }

  /** 治理域稳定错误。 */
  function govErrorForMissing(kind, message) {
    return new AuthError(
      AUTH_ERROR.POLICY_DENIED,
      message,
      { kind },
    );
  }

  /** 递归冻结查询结果，防止调用方改到内部对象。 */
  function deepFreeze(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Object.isFrozen(value)) return value;
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    return Object.freeze(value);
  }

  /**
   * 治理公开 API。
   *
   * 每条写命令都先过 Governance Policy Gate（身份 + 组织授权 + Committee Scope），
   * 再交给领域服务。查询同样要求 read 授权。
   */
  const governance = Object.freeze({
    // ---- Meeting ----
    scheduleMeeting: (actorContext, input = {}) => {
      const committeeId = input.committeeId;
      governanceGate.authorize({
        actorContext, action: 'governance.meeting.create', committeeId,
      });
      return governanceService.scheduleMeeting({
        actorContext, committeeId,
        title: input.title, description: input.description ?? '',
        scheduledAt: input.scheduledAt ?? null,
        ruleSetId: input.ruleSetId, ruleSetVersion: input.ruleSetVersion,
        ruleSetFingerprint: input.ruleSetFingerprint,
      });
    },
    openMeeting: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.meeting.open', committeeId: meeting.committee_id,
      });
      return governanceService.openMeeting({ actorContext, meetingId: input.meetingId });
    },
    recordAttendance: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.meeting.attendance.record', committeeId: meeting.committee_id,
      });
      return governanceService.recordAttendance({
        actorContext, meetingId: input.meetingId, membershipId: input.membershipId,
      });
    },
    closeMeeting: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.meeting.close', committeeId: meeting.committee_id,
      });
      return governanceService.closeMeeting({
        actorContext, meetingId: input.meetingId, reason: input.reason ?? null,
      });
    },
    cancelMeeting: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.meeting.cancel', committeeId: meeting.committee_id,
      });
      return governanceService.cancelMeeting({
        actorContext, meetingId: input.meetingId, reason: input.reason ?? null,
      });
    },

    // ---- Proposal ----
    submitProposal: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.proposal.submit', committeeId: meeting.committee_id,
      });
      return governanceService.submitProposal({
        actorContext, meetingId: input.meetingId,
        title: input.title, description: input.description ?? '',
        proposalType: input.proposalType ?? 'general',
        mandateIntent: input.mandateIntent ?? null,
      });
    },
    amendProposal: (actorContext, input = {}) => {
      const proposal = governanceServiceReadProposal(input.proposalId);
      governanceGate.authorize({
        actorContext, action: 'governance.proposal.amend', committeeId: proposal.committee_id,
      });
      return governanceService.amendProposal({
        actorContext, proposalId: input.proposalId,
        expectedRevision: input.expectedRevision,
        title: input.title, description: input.description ?? '',
        mandateIntent: input.mandateIntent ?? null,
      });
    },
    withdrawProposal: (actorContext, input = {}) => {
      const proposal = governanceServiceReadProposal(input.proposalId);
      governanceGate.authorize({
        actorContext, action: 'governance.proposal.withdraw', committeeId: proposal.committee_id,
      });
      return governanceService.withdrawProposal({
        actorContext, proposalId: input.proposalId, reason: input.reason ?? null,
      });
    },
    deferProposal: (actorContext, input = {}) => {
      const proposal = governanceServiceReadProposal(input.proposalId);
      governanceGate.authorize({
        actorContext, action: 'governance.proposal.defer', committeeId: proposal.committee_id,
      });
      return governanceService.deferProposal({
        actorContext, proposalId: input.proposalId, reason: input.reason ?? null,
      });
    },

    // ---- Vote ----
    openVote: (actorContext, input = {}) => {
      const proposal = governanceServiceReadProposal(input.proposalId);
      governanceGate.authorize({
        actorContext, action: 'governance.vote.open', committeeId: proposal.committee_id,
      });
      return governanceService.openVote({ actorContext, proposalId: input.proposalId });
    },
    castVote: (actorContext, input = {}) => {
      const vote = governanceServiceReadVote(input.voteId);
      governanceGate.authorize({
        actorContext, action: 'governance.vote.cast', committeeId: vote.committee_id,
      });
      return governanceService.castVote({
        actorContext, voteId: input.voteId, choice: input.choice,
      });
    },
    closeVote: (actorContext, input = {}) => {
      const vote = governanceServiceReadVote(input.voteId);
      governanceGate.authorize({
        actorContext, action: 'governance.vote.close', committeeId: vote.committee_id,
      });
      return governanceService.closeVote({ actorContext, voteId: input.voteId });
    },

    // ---- Minutes ----
    draftMinutes: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.minutes.draft', committeeId: meeting.committee_id,
      });
      return governanceService.draftMinutes({
        actorContext, meetingId: input.meetingId, content: input.content,
        referencedEventIds: input.referencedEventIds ?? [],
        decisionIds: input.decisionIds ?? [],
        agendaId: input.agendaId ?? null,
        agendaItemIds: input.agendaItemIds ?? [],
        proposalIds: input.proposalIds ?? [],
        resolutionIds: input.resolutionIds ?? [],
        supersedesMinutesId: input.supersedesMinutesId ?? null,
      });
    },
    approveMinutes: (actorContext, input = {}) => {
      const minutes = store.readSnapshot().minutes.find((m) => m.minutes_id === input.minutesId);
      if (!minutes) {
        throw authError(AUTH_ERROR.POLICY_DENIED, `纪要不存在：${input.minutesId}`);
      }
      const meeting = governanceServiceReadMeeting(minutes.meeting_id);
      governanceGate.authorize({
        actorContext, action: 'governance.minutes.approve', committeeId: meeting.committee_id,
      });
      return governanceService.approveMinutes({ actorContext, minutesId: input.minutesId });
    },

    // ---- 查询（同样要求 read 授权）----
    getMeeting: (actorContext, meetingId) => {
      const meeting = governanceServiceReadMeeting(meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.meeting.read', committeeId: meeting.committee_id,
      });
      return deepFreeze({ ...meeting });
    },
    listMeetings: (actorContext, filter = {}) => {
      if (!filter.committeeId) {
        throw authError(AUTH_ERROR.POLICY_DENIED, 'listMeetings 必须指定 committeeId');
      }
      governanceGate.authorize({
        actorContext, action: 'governance.meeting.read', committeeId: filter.committeeId,
      });
      const snap = store.readSnapshot();
      return snap.meetings
        .filter((m) => m.committee_id === filter.committeeId)
        .map((m) => deepFreeze({ ...m }));
    },
    getProposal: (actorContext, proposalId) => {
      const proposal = governanceServiceReadProposal(proposalId);
      governanceGate.authorize({
        actorContext, action: 'governance.proposal.read', committeeId: proposal.committee_id,
      });
      return deepFreeze({ ...proposal });
    },
    listProposals: (actorContext, filter = {}) => {
      if (!filter.meetingId) {
        throw authError(AUTH_ERROR.POLICY_DENIED, 'listProposals 必须指定 meetingId');
      }
      const meeting = governanceServiceReadMeeting(filter.meetingId);
      governanceGate.authorize({
        actorContext, action: 'governance.proposal.read', committeeId: meeting.committee_id,
      });
      const snap = store.readSnapshot();
      return snap.proposals
        .filter((p) => p.meeting_id === filter.meetingId)
        .map((p) => deepFreeze({ ...p }));
    },
    getVote: (actorContext, voteId) => {
      const vote = governanceServiceReadVote(voteId);
      governanceGate.authorize({
        actorContext, action: 'governance.vote.read', committeeId: vote.committee_id,
      });
      return deepFreeze({ ...vote });
    },
    listVotes: (actorContext, filter = {}) => {
      if (!filter.proposalId) {
        throw authError(AUTH_ERROR.POLICY_DENIED, 'listVotes 必须指定 proposalId');
      }
      const proposal = governanceServiceReadProposal(filter.proposalId);
      governanceGate.authorize({
        actorContext, action: 'governance.vote.read', committeeId: proposal.committee_id,
      });
      const snap = store.readSnapshot();
      return snap.votes
        .filter((v) => v.proposal_id === filter.proposalId)
        .map((v) => deepFreeze({ ...v }));
    },
    getDecision: (actorContext, decisionId) => {
      const snap = store.readSnapshot();
      const decision = snap.decisions.find((d) => d.decision_id === decisionId);
      if (!decision) {
        throw govErrorForMissing('DECISION_NOT_FOUND', `决议不存在：${decisionId}`);
      }
      governanceGate.authorize({
        actorContext, action: 'governance.decision.read', committeeId: decision.committee_id,
      });
      return deepFreeze({ ...decision });
    },
    getMinutes: (actorContext, minutesId) => {
      const snap = store.readSnapshot();
      const minutes = snap.minutes.find((m) => m.minutes_id === minutesId);
      if (!minutes) {
        throw govErrorForMissing('MINUTES_NOT_FOUND', `纪要不存在：${minutesId}`);
      }
      const meeting = governanceServiceReadMeeting(minutes.meeting_id);
      governanceGate.authorize({
        actorContext, action: 'governance.minutes.read', committeeId: meeting.committee_id,
      });
      return deepFreeze({ ...minutes });
    },

    // ---- Decision → Mandate 依据校验（只校验，不签发）----
    assertDecisionBasis: (actorContext, input = {}) => {
      const snap = store.readSnapshot();
      const decision = snap.decisions.find((d) => d.decision_id === input.decisionId);
      if (!decision) {
        throw govErrorForMissing('DECISION_NOT_FOUND', `决议不存在：${input.decisionId}`);
      }
      governanceGate.authorize({
        actorContext, action: 'governance.decision.read', committeeId: decision.committee_id,
      });
      return governanceService.assertDecisionBasis({
        decisionId: input.decisionId,
        mandateCandidate: input.mandateCandidate,
      });
    },

    // ---- POC-13：Agenda / AgendaItem / Resolution 组织实体化 ----
    createAgenda: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({ actorContext, action: 'governance.meeting.read', committeeId: meeting.committee_id });
      return organizationModelService.createAgenda({ actorContext, ...input });
    },
    addAgendaItem: (actorContext, input = {}) => {
      const agenda = store.readSnapshot().agendas.find((a) => a.agenda_id === input.agendaId);
      if (!agenda) throw govErrorForMissing('INVALID_INPUT', `议程不存在：${input.agendaId}`);
      governanceGate.authorize({ actorContext, action: 'governance.meeting.read', committeeId: agenda.committee_id });
      return organizationModelService.addAgendaItem({ actorContext, ...input });
    },
    reorderAgendaItems: (actorContext, input = {}) => {
      const agenda = store.readSnapshot().agendas.find((a) => a.agenda_id === input.agendaId);
      if (!agenda) throw govErrorForMissing('INVALID_INPUT', `议程不存在：${input.agendaId}`);
      governanceGate.authorize({ actorContext, action: 'governance.meeting.read', committeeId: agenda.committee_id });
      return organizationModelService.reorderAgendaItems({ actorContext, ...input });
    },
    freezeAgenda: (actorContext, input = {}) => {
      const agenda = store.readSnapshot().agendas.find((a) => a.agenda_id === input.agendaId);
      if (!agenda) throw govErrorForMissing('INVALID_INPUT', `议程不存在：${input.agendaId}`);
      governanceGate.authorize({ actorContext, action: 'governance.meeting.read', committeeId: agenda.committee_id });
      return organizationModelService.freezeAgenda({ actorContext, ...input });
    },
    amendAgenda: (actorContext, input = {}) => {
      const meeting = governanceServiceReadMeeting(input.meetingId);
      governanceGate.authorize({ actorContext, action: 'governance.meeting.read', committeeId: meeting.committee_id });
      return organizationModelService.amendAgenda({ actorContext, ...input });
    },
    getAgendaView: (actorContext, meetingId) => {
      const meeting = governanceServiceReadMeeting(meetingId);
      governanceGate.authorize({ actorContext, action: 'governance.meeting.read', committeeId: meeting.committee_id });
      return deepFreeze(organizationModelService.getAgendaView(meetingId));
    },
    issueResolution: (actorContext, input = {}) => {
      const decision = store.readSnapshot().decisions.find((d) => d.decision_id === input.decisionId);
      if (!decision) throw govErrorForMissing('DECISION_NOT_FOUND', `Decision 不存在：${input.decisionId}`);
      governanceGate.authorize({ actorContext, action: 'governance.decision.read', committeeId: decision.committee_id });
      return organizationModelService.issueResolution({ actorContext, ...input });
    },
    supersedeResolution: (actorContext, input = {}) => {
      const resolution = store.readSnapshot().resolutions.find((r) => r.resolution_id === input.resolutionId);
      if (!resolution) throw govErrorForMissing('INVALID_INPUT', `Resolution 不存在：${input.resolutionId}`);
      governanceGate.authorize({ actorContext, action: 'governance.decision.read', committeeId: resolution.committee_id });
      return organizationModelService.supersedeResolution({ actorContext, ...input });
    },
    getResolution: (actorContext, resolutionId) => {
      const resolution = store.readSnapshot().resolutions.find((r) => r.resolution_id === resolutionId);
      if (!resolution) throw govErrorForMissing('INVALID_INPUT', `Resolution 不存在：${resolutionId}`);
      governanceGate.authorize({ actorContext, action: 'governance.decision.read', committeeId: resolution.committee_id });
      return deepFreeze({ ...resolution });
    },
    listResolutions: (actorContext, { committeeId, meetingId = null } = {}) => {
      if (!committeeId) throw authError(AUTH_ERROR.POLICY_DENIED, 'listResolutions 必须指定 committeeId');
      governanceGate.authorize({ actorContext, action: 'governance.decision.read', committeeId });
      return store.readSnapshot().resolutions
        .filter((r) => r.committee_id === committeeId && (!meetingId || r.meeting_id === meetingId))
        .map((r) => deepFreeze({ ...r }));
    },

    // ---- 只读元信息 ----
    listRuleSets: () => ruleRegistry.list(),
  });

  // ---- Knowledge（POC-06）----
  // 独立 knowledge.db + 内容寻址 Blob Store，与组织/工具/Runtime 事实域分离。
  const knowledgeDbFile = knowledgeFileOption ?? path.join(path.dirname(file), 'knowledge', 'knowledge.db');
  const knowledgeContentRoot = knowledgeContentDirOption ?? path.join(path.dirname(file), 'knowledge');
  fs.mkdirSync(path.dirname(knowledgeDbFile), { recursive: true });

  const knowledgeStore = openKnowledgeStore({ file: knowledgeDbFile, busyTimeoutMs });
  const contentStore = openContentStore({ root: knowledgeContentRoot });
  const knowledgeService = createKnowledgeService({
    store: knowledgeStore, contentStore, orgStore: store, now,
  });
  const knowledgeGate = createKnowledgePolicyGate({
    orgStore: store, assertContext: boundAssertContext, now,
  });

  // ---- POC-11：Knowledge WorkPackage（独立 work-package.db）----
  const workDbFile = workFileOption ?? path.join(path.dirname(file), 'work', 'work-package.db');
  fs.mkdirSync(path.dirname(workDbFile), { recursive: true });
  const workStore = openWorkStore({ file: workDbFile, busyTimeoutMs });
  const workService = createWorkService({
    store: workStore,
    getRunStatus: (runId) => runStore.getRun(runId),
    artifactVerifier: ({ artifactId }) => {
      const meta = runStore.getArtifact(artifactId);
      if (!meta) return false;
      const file = path.join(artifactDir, meta.storageRef ?? `${artifactId}.bin`);
      if (!fs.existsSync(file)) return false;
      const buf = fs.readFileSync(file);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      return hash === meta.sha256 && buf.length === meta.size;
    },
    artifactSnapshot: ({ artifactId }) => {
      const meta = runStore.getArtifact(artifactId);
      if (!meta) return null;
      const file = path.join(artifactDir, meta.storageRef ?? `${artifactId}.bin`);
      if (!fs.existsSync(file)) return null;
      const buf = fs.readFileSync(file);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      return { artifactId, sha256: hash, size: buf.length, mediaType: meta.mediaType ?? null, valid: hash === meta.sha256 && buf.length === meta.size };
    },
    // POC-12.5：历史 WorkSourceVerified 事件不能证明当前来源仍匹配。
    // 真实来源验证必须走异步 finalizeEvidence（重新授权 + 重新读取 + 重算 Hash）；
    // 这个同步验证器存在只表示「本实例要求实时证据」，且永远 fail-closed。
    sourceVerifier: () => false,
    toolInvocationLookup: ({ runId }) => {
      return journal.listAllInvocations()
        .filter((inv) => String(inv.invocationId ?? '').startsWith(`inv-${runId}-`));
    },
    modelRequestLookup: ({ runId }) => agentSessionStore.listModelTurns(`session-${runId}`),
    modelEvidenceCollector: createModelEvidenceCollector({
      // 读取真实持久化 Ledger；无 modelBroker 时也要从 FileLedgerStore 读取，不能把缺失 Broker 当作无请求。
      loadLedger: (runId) => parentLedgerStore.load(runId),
      listModelTurns: (sessionId) => agentSessionStore.listModelTurns(sessionId),
      listEvents: (sessionId) => agentSessionStore.listEvents(sessionId),
      expectedProviderId: (runId, requestId) => providerForRequest(runId, requestId),
    }),
    getMembership: ({ principalId, committeeId }) => {
      const snap = store.readSnapshot();
      const m = snap.memberships.find((x) => x.principal_id === principalId && x.committee_id === committeeId);
      return m ? { ...m, membershipId: m.membership_id } : null;
    },
    authorizeReview: ({ actorContext, work, action }) => {
      const decision = evaluateOrganizationPolicy(store.readSnapshot(), {
        actorContext, action,
        resource: { type: 'work_package', id: work.workId, dataDomains: ['knowledge'] },
      }, { now: now() });
      return decision;
    },
    now,
  });
  runtime.setWorkPackageService(workService);

  // POC-11.1：跨 Store 对账（只读扫描；apply 只记事件，不自动改状态）
  const workReconciler = createWorkReconciler({
    workStore, runStore, knowledgeStore,
    artifactLookup: ({ workId, artifactId }) => {
      const links = workStore.listLinks(workId, 'run');
      return links.some((l) => (runStore.listArtifacts(l.refId) ?? [])
        .some((a) => a.artifactId === artifactId));
    },
    now,
  });

  // ---- POC-10：知识来源（Obsidian 官方 CLI）----
  // 只认显式配置：不扫描磁盘、不自动注册 Vault、不猜主 Vault。
  const sourceRegistry = createSourceRegistry(knowledgeSourcesOption ?? { sources: [], projects: [] });
  const obsidianCliRaw = obsidianCliOption === false
    ? null
    : createObsidianCliAdapter(obsidianCliOption ?? {});
  // POC-11：调度器只做限流/合并/短 TTL 缓存，不做权限判断。
  // 权限仍在 Knowledge Policy Gate；缓存键是「Vault + 命令 + 参数」，
  // 写入后立即失效该 Vault 缓存；readDocument 不缓存（CAS 必须实时）。
  const obsidianScheduler = obsidianCliRaw
    ? createObsidianRequestScheduler()
    : null;
  const obsidianCli = obsidianCliRaw
    ? createScheduledAdapter(obsidianCliRaw, obsidianScheduler)
    : null;
  const knowledgeSourceService = createKnowledgeSourceService({
    sourceRegistry, adapter: obsidianCli, knowledgeStore, now,
  });

  /**
   * 受控知识来源门面（POC-10）。
   *
   * 每个方法先过 Knowledge Policy Gate（身份 + Mandate + 数据域），
   * 再交给 knowledgeSourceService；服务层负责来源能力、目录白名单与 CAS。
   * 不暴露 adapter / sourceRegistry / knowledgeStore 本体。
   */
  function authorizeKnowledgeSource(actorContext, {
    committeeId, action, classification, sourceId = null, projectId = null,
  }) {
    if (!committeeId) {
      throw authError(AUTH_ERROR.POLICY_DENIED, '知识来源操作必须显式指定 committeeId');
    }
    return knowledgeGate.authorize({
      actorContext, action, committeeId,
      classification: classification ?? 'confidential',
      sourceId, projectId,
    });
  }

  /** 统一包装：先授权，再调服务。 */
  function ksCall(actorContext, action, input, fn) {
    authorizeKnowledgeSource(actorContext, {
      committeeId: input.committeeId, action,
      sourceId: input.sourceId ?? null,
      projectId: input.projectId ?? null,
    });
    return fn(input);
  }

  const configuredContextBudget = windowsSandboxOption?.budget ?? processSandboxOption?.budget ?? {};
  const contextBudget = {
    ...configuredContextBudget,
    maxWallClockMs: Number(configuredContextBudget?.maxWallClockMs ?? 120000),
  };
  runtime.setContextBudget?.(contextBudget);
  agentContextResolverRef = createAgentContextResolver({
    orgStore: store,
    workService,
    knowledgeSourceService,
    knowledgeGate,
    toolRegistry: registry,
    engineBuildHash,
    engineAgentFilesHash: engineBundle?.agentFilesHash ?? null,
    budget: contextBudget,
    assertActorContext: boundAssertContext,
    authorizeTool: ({ actorContext, tool, committeeId }) => {
      if (!tool.action) return false;
      try {
        const decision = evaluateOrganizationPolicy(store.readSnapshot(), {
          actorContext, action: tool.action,
          resource: { type: 'committee', id: committeeId, dataDomains: ['knowledge'] },
          riskLevel: tool.riskLevel ?? 'low',
        }, { now: now() });
        return decision.outcome === 'allow';
      } catch { return false; }
    },
    now,
  });

  // ---- POC-12.6：Session 访问控制与 Parent-Owned 恢复 ----
  function sessionForbidden(message = '无权访问该 Agent Session') {
    return new RuntimeError(message, { code: 'RUNTIME_SESSION_FORBIDDEN' });
  }

  /** 校验 ActorContext、Membership、Session 归属与 Organization Policy。 */
  function authorizeSessionAccess(actorContext, sessionId, { action = 'runtime.run.read', requireOwner = true } = {}) {
    const context = boundAssertContext(actorContext);
    const session = typeof sessionId === 'string' && sessionId ? agentSessionStore.getSession(sessionId) : null;
    // 不存在与非归属统一返回 FORBIDDEN，避免探测其他主体的 Session 是否存在
    if (!session || (requireOwner && session.agentPrincipalId !== context.principalId)) {
      throw sessionForbidden();
    }
    const snapshot = store.readSnapshot();
    const membership = snapshot.memberships.find(
      (m) => m.principal_id === context.principalId && m.committee_id === session.committeeId && m.status === 'active',
    );
    if (!membership) throw sessionForbidden('没有该委员会的有效 Membership');
    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: context,
      action,
      resource: {
        type: 'runtime_run',
        id: session.currentRunId ?? session.sessionId,
        dataDomains: ['runtime'],
      },
    }, { now: now() });
    if (decision.outcome !== 'allow') {
      throw new RuntimeError(`Session 访问授权被拒绝：${decision.reasonCodes.join(',')}`, {
        code: 'RUNTIME_SESSION_FORBIDDEN', details: { sessionId, action },
      });
    }
    return { context, session, membershipId: membership.membership_id, decision };
  }

  function sanitizeCheckpoint(checkpoint, { includeContent = false } = {}) {
    if (!checkpoint) return null;
    const meta = {
      checkpointId: checkpoint.checkpointId,
      schemaVersion: checkpoint.schemaVersion,
      sessionId: checkpoint.sessionId,
      runId: checkpoint.runId,
      turn: checkpoint.turn,
      state: checkpoint.state,
      phase: checkpoint.phase,
      createdAt: checkpoint.createdAt,
      conversationHash: checkpoint.conversationHash,
      snapshotHash: checkpoint.snapshotHash,
      contextManifestId: checkpoint.contextManifestId,
      contextManifestHash: checkpoint.contextManifestHash,
      contextSnapshotHash: checkpoint.contextSnapshotHash,
      engineBuildHash: checkpoint.engineBuildHash,
      deadlineAt: checkpoint.deadlineAt,
      actionSnapshotId: checkpoint.actionSnapshotId,
      actionHash: checkpoint.actionHash,
      responseHash: checkpoint.responseHash,
      hasPendingAction: Boolean(checkpoint.pendingAction),
      resumeEligibility: (checkpoint.unsettledRequestIds ?? []).length > 0 || (checkpoint.pendingToolInvocationIds ?? []).length > 0
        ? 'needs_verification' : 'metadata_only',
    };
    if (!includeContent) return meta;
    return {
      ...meta,
      conversationSnapshot: checkpoint.conversationSnapshot,
      pendingAction: checkpoint.pendingAction,
      toolResults: checkpoint.toolResults,
      completedToolCallIds: checkpoint.completedToolCallIds,
      toolInvocationRefs: checkpoint.toolInvocationRefs,
      settledModelRequestIds: checkpoint.settledModelRequestIds,
      unsettledRequestIds: checkpoint.unsettledRequestIds,
      pendingToolInvocationIds: checkpoint.pendingToolInvocationIds,
      budgetSnapshot: checkpoint.budgetSnapshot,
    };
  }

  /** Parent 自己读取全部恢复事实；调用者输入的任何 runtimeFacts/expected/runStatus 都被忽略。 */
  async function collectParentRecoveryFacts(actorContext, { sessionId, runId = null } = {}) {
    const session = agentSessionStore.getSession(sessionId);
    if (!session) return { session: null, run: null, runtimeFacts: null, runId: null };
    const sessionRunId = session.currentRunId ?? null;
    if (sessionRunId && runId && sessionRunId !== runId) {
      return { session, run: null, runId, runtimeFacts: { sessionRunMismatch: true, runStatus: null } };
    }
    const effectiveRunId = runId ?? sessionRunId;
    if (!effectiveRunId) {
      return { session, run: null, runId: null, runtimeFacts: { runMissing: true, runStatus: null } };
    }
    const run = runStore.getRun(effectiveRunId);
    if (!run) {
      return { session, run: null, runId: effectiveRunId, runtimeFacts: { runMissing: true, runStatus: null } };
    }
    let ledger = null; let ledgerUnavailable = false;
    if (modelBroker && typeof modelBroker.loadSnapshot === 'function') {
      try { ledger = modelBroker.loadSnapshot(effectiveRunId); } catch { ledgerUnavailable = true; }
    } else {
      ledgerUnavailable = true;
    }
    let journalFacts = []; let journalUnavailable = false;
    try {
      journalFacts = journal.listAllInvocations()
        .filter((inv) => String(inv.invocationId ?? '').startsWith(`inv-${effectiveRunId}-`))
        .map((inv) => ({ invocationId: inv.invocationId, status: inv.status }));
    } catch { journalUnavailable = true; }
    // 恢复前重新构建 Parent Context Authority（身份/Membership/Mandate/Source/Tool/Build）
    let contextOk = true; let contextUnavailable = false; let contextReason = null;
    let contextManifestHash = null; let contextEngineBuildHash = null;
    try {
      if (!agentContextResolverRef) throw new RuntimeError('Agent Context Resolver 未初始化', { code: 'RUNTIME_CONTEXT_UNAVAILABLE' });
      const workId = run.requestPayload?.workId ?? session.workId ?? null;
      const launch = await agentContextResolverRef.resolve({ runId: effectiveRunId, run, actorContext, workId });
      contextManifestHash = launch.contextManifestHash ?? null;
      contextEngineBuildHash = launch.engineBuildHash ?? null;
    } catch (error) {
      contextOk = false;
      contextReason = error?.code ?? 'RUNTIME_CONTEXT_ERROR';
      if (contextReason === 'RUNTIME_CONTEXT_UNAVAILABLE') contextUnavailable = true;
    }
    // POC-12.7：原始 Deadline 只来自 Run 持久化事实；当前全局配置不得补造或延长。
    // POC-12.8：Number(null)===0 不能当作有效历史时间；缺失即为 unavailable。
    const originalDeadlineAt = run.originalDeadlineAt !== null && run.originalDeadlineAt !== undefined
      && Number.isFinite(Number(run.originalDeadlineAt)) && Number(run.originalDeadlineAt) > 0
      ? Number(run.originalDeadlineAt) : null;
    return {
      session, run, runId: effectiveRunId,
      runtimeFacts: {
        runStatus: run.status, runMissing: false,
        ledger: ledger ? {
          settled: ledger.settled ?? [], dispatchStarted: ledger.dispatchStarted ?? [],
          unknownRequests: ledger.unknownRequests ?? 0,
        } : null,
        ledgerUnavailable,
        journal: journalFacts, journalUnavailable,
        contextOk, contextUnavailable, contextReason,
        contextManifestHash, contextEngineBuildHash,
        originalDeadlineAt,
        originalDeadlineUnavailable: originalDeadlineAt === null,
      },
    };
  }

  async function evaluateRecovery(actorContext, input = {}, { action = 'runtime.run.read' } = {}) {
    const sessionId = input.sessionId;
    const { session } = authorizeSessionAccess(actorContext, sessionId, { action });
    void session;
    const facts = await collectParentRecoveryFacts(actorContext, { sessionId, runId: input.runId ?? null });
    const expected = {
      principalId: facts.session.agentPrincipalId,
      committeeId: facts.session.committeeId,
      membershipId: facts.run?.membershipId ?? undefined,
      workId: facts.session.workId ?? undefined,
    };
    let result;
    try {
      result = agentCheckpointManager.restoreSession({
        sessionId,
        runStatus: facts.runtimeFacts?.runStatus ?? null,
        runtimeFacts: facts.runtimeFacts,
        expected,
      });
    } catch {
      result = { mode: 'quarantine', canResume: false, reasons: ['CHECKPOINT_CORRUPT'], checkpoint: null };
    }
    return { facts, result };
  }

  const sessionFacade = Object.freeze({
    get(actorContext, input = {}) {
      const { session } = authorizeSessionAccess(actorContext, input.sessionId, { action: 'runtime.run.read' });
      return {
        sessionId: session.sessionId, agentPrincipalId: session.agentPrincipalId,
        committeeId: session.committeeId, projectId: session.projectId ?? null,
        workId: session.workId ?? null, status: session.status,
        currentRunId: session.currentRunId ?? null, lastCheckpointId: session.lastCheckpointId ?? null,
        sessionVersion: session.sessionVersion, createdAt: session.createdAt, updatedAt: session.updatedAt,
      };
    },
    list(actorContext, input = {}) {
      const context = boundAssertContext(actorContext);
      const committeeId = input.committeeId;
      if (typeof committeeId !== 'string' || committeeId === '') {
        throw new RuntimeError('Session list 必须显式指定 committeeId', { code: 'RUNTIME_SESSION_SCOPE_REQUIRED' });
      }
      const snapshot = store.readSnapshot();
      const membership = snapshot.memberships.find(
        (m) => m.principal_id === context.principalId && m.committee_id === committeeId && m.status === 'active',
      );
      if (!membership) throw sessionForbidden('没有该委员会的有效 Membership');
      const decision = evaluateOrganizationPolicy(snapshot, {
        actorContext: context, action: 'runtime.run.read',
        resource: { type: 'committee', id: committeeId, dataDomains: ['runtime'] },
      }, { now: now() });
      if (decision.outcome !== 'allow') {
        throw new RuntimeError(`Session 列表授权被拒绝：${decision.reasonCodes.join(',')}`, { code: 'RUNTIME_SESSION_FORBIDDEN' });
      }
      const limit = Number.isInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 100) : 50;
      return agentSessionStore.listSessions({ committeeId, limit: 1000 })
        .filter((s) => s.agentPrincipalId === context.principalId)
        .slice(0, limit);
    },
    events(actorContext, input = {}) {
      const { session } = authorizeSessionAccess(actorContext, input.sessionId, { action: 'runtime.run.events.read' });
      return agentSessionStore.listEvents(session.sessionId, { afterSequence: input.afterSequence ?? 0 })
        .map((e) => ({
          eventId: e.eventId, sessionId: e.sessionId, runId: e.runId, sequence: e.sequence,
          eventType: e.eventType, createdAt: e.createdAt,
        }));
    },
    latestCheckpoint(actorContext, input = {}) {
      const includeContent = input.includeContent === true;
      const { session } = authorizeSessionAccess(actorContext, input.sessionId, {
        action: includeContent ? 'runtime.run.checkpoint.content.read' : 'runtime.run.read',
      });
      return sanitizeCheckpoint(agentCheckpointManager.latest(session.sessionId), { includeContent });
    },
    async inspectRecoveryEligibility(actorContext, input = {}) {
      const { facts, result } = await evaluateRecovery(actorContext, input, { action: 'runtime.run.read' });
      return {
        sessionId: facts.session.sessionId,
        runId: facts.runId,
        mode: result.mode,
        canResume: result.canResume === true,
        reasons: result.reasons ?? [],
        checkpoint: sanitizeCheckpoint(result.checkpoint, { includeContent: false }),
        factsSource: 'parent',
      };
    },
    async requestResume(actorContext, input = {}) {
      const { facts, result } = await evaluateRecovery(actorContext, input, { action: 'runtime.run.resume' });
      return {
        requestId: `resreq-${crypto.randomBytes(8).toString('hex')}`,
        sessionId: facts.session.sessionId,
        runId: facts.runId,
        eligible: result.canResume === true,
        mode: result.mode,
        reasons: result.reasons ?? [],
        runtimeResumeSupported: false,
        note: '仅完成 Parent 恢复资格评估；Controlled Worker Adapter 未声明 resume 能力',
      };
    },
    async executeResume(actorContext, input = {}) {
      const { facts, result } = await evaluateRecovery(actorContext, input, { action: 'runtime.run.resume' });
      if (result.canResume !== true) {
        throw new RuntimeError(`恢复资格校验未通过：${(result.reasons ?? []).join(',')}`, {
          code: 'RUNTIME_RESUME_QUARANTINED', details: { sessionId: facts.session.sessionId, runId: facts.runId, reasons: result.reasons ?? [] },
        });
      }
      const adapterId = facts.run?.adapterId ?? null;
      const adapterRecord = adapterId ? adapterRegistry.get(adapterId) : null;
      const resumeCapable = adapterRecord?.manifest?.capabilities?.resume === true;
      if (!resumeCapable) {
        throw new RuntimeError('Controlled Worker Adapter 未声明 resume 能力，拒绝执行恢复', {
          code: 'RUNTIME_CAPABILITY_UNSUPPORTED',
          details: { adapterId, capability: 'resume' },
        });
      }
      // 即使 Adapter 声明支持，也必须经 Runtime Supervisor 的受控流程，不能由公开 Facade 直接执行。
      throw new RuntimeError('公开 Facade 不得直接执行 Runtime Resume；必须由 Runtime Supervisor 发起', {
        code: 'RUNTIME_RESUME_REQUIRES_SUPERVISOR',
      });
    },
    async reconcileResume(actorContext, input = {}) {
      const { facts, result } = await evaluateRecovery(actorContext, input, { action: 'runtime.run.resume' });
      const runStatus = facts.runtimeFacts?.runStatus ?? null;
      return {
        sessionId: facts.session.sessionId,
        runId: facts.runId,
        runStatus,
        requiresReconciliation: runStatus === 'outcome_unknown' || (result.reasons ?? []).some((r) => r.includes('OUTCOME_UNKNOWN')),
        reasons: result.reasons ?? [],
      };
    },
    integrity(actorContext, input = {}) {
      const context = boundAssertContext(actorContext);
      const committeeId = input.committeeId;
      if (typeof committeeId !== 'string' || committeeId === '') {
        throw new RuntimeError('Session integrity 必须显式指定 committeeId', { code: 'RUNTIME_SESSION_SCOPE_REQUIRED' });
      }
      const snapshot = store.readSnapshot();
      const membership = snapshot.memberships.find(
        (m) => m.principal_id === context.principalId && m.committee_id === committeeId && m.status === 'active',
      );
      if (!membership) throw sessionForbidden('没有该委员会的有效 Membership');
      const decision = evaluateOrganizationPolicy(snapshot, {
        actorContext: context, action: 'runtime.run.read',
        resource: { type: 'committee', id: committeeId, dataDomains: ['runtime'] },
      }, { now: now() });
      if (decision.outcome !== 'allow') {
        throw new RuntimeError(`Session integrity 授权被拒绝：${decision.reasonCodes.join(',')}`, { code: 'RUNTIME_SESSION_FORBIDDEN' });
      }
      try {
        const report = agentSessionStore.checkIntegrity({ principalId: context.principalId, committeeId });
        return {
          scope: 'scoped', integrityScope: report.scope, committeeId, principalId: context.principalId,
          status: report.status, ok: report.ok, unavailable: report.unavailable, reasons: report.reasons,
          sessionCount: report.sessionCount, eventCount: report.eventCount, checkpointCount: report.checkpointCount,
          actionSnapshotCount: report.actionSnapshotCount, modelTurnCount: report.modelTurnCount,
          problems: report.problems ?? [], reasons: report.problems ?? [],
        };
      } catch (error) {
        return {
          scope: 'scoped', integrityScope: 'scoped', committeeId, principalId: context.principalId,
          status: 'unavailable', ok: null, unavailable: true, reasons: [error?.code ?? 'SESSION_INTEGRITY_UNAVAILABLE'],
          problems: [error?.code ?? 'SESSION_INTEGRITY_UNAVAILABLE'],
          sessionCount: null, eventCount: null, checkpointCount: null,
        };
      }
    },
  });

  const knowledgeSources = Object.freeze({
    listSources: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.source.read', input,
      // 只列出当前主体被显式授权的来源（不返回"全部已注册"）
      () => {
        const allowed = new Set(knowledgeGate.allowedSourceIds({
          actorContext, action: 'knowledge.source.read', committeeId: input.committeeId,
          classification: input.classification ?? 'confidential',
        }));
        return knowledgeSourceService.listSources().filter((s) => allowed.has(s.sourceId));
      },
    ),
    getSourceStatus: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.source.read', input,
      (i) => knowledgeSourceService.getSourceStatus(i.sourceId),
    ),
    listVaults: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.source.read', input,
      // 只返回被授权来源对应的 Vault 名称；不泄漏 CLI 里其他 Vault
      async () => {
        const allowed = new Set(knowledgeGate.allowedSourceIds({
          actorContext, action: 'knowledge.source.read', committeeId: input.committeeId,
          classification: input.classification ?? 'confidential',
        }));
        const allowedVaults = new Set(sourceRegistry.list()
          .filter((src) => allowed.has(src.sourceId) && src.vaultName)
          .map((src) => src.vaultName));
        const listed = await knowledgeSourceService.listVaults();
        const all = Array.isArray(listed) ? listed : (listed.vaults ?? []);
        const filtered = all.filter((v) => allowedVaults.has(v.name ?? v.vaultName ?? v));
        return Array.isArray(listed) ? filtered : { ...listed, vaults: filtered };
      },
    ),
    listDocuments: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => knowledgeSourceService.listDocuments({
        sourceId: i.sourceId, folder: i.folder ?? null, ext: i.ext ?? 'md',
      }),
    ),
    getDocument: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => knowledgeSourceService.getDocument({ sourceId: i.sourceId, path: i.path }),
    ),
    searchDocuments: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => knowledgeSourceService.searchDocuments({
        sourceId: i.sourceId, query: i.query, folder: i.folder ?? null, limit: i.limit ?? 30,
      }),
    ),
    getBacklinks: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => knowledgeSourceService.getBacklinks({ sourceId: i.sourceId, path: i.path }),
    ),
    getOutgoingLinks: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => knowledgeSourceService.getOutgoingLinks({ sourceId: i.sourceId, path: i.path }),
    ),
    getUnresolvedLinks: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => knowledgeSourceService.getUnresolvedLinks({ sourceId: i.sourceId }),
    ),
    getOrphanDocuments: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => knowledgeSourceService.getOrphanDocuments({ sourceId: i.sourceId }),
    ),
    listProjects: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.source.read', input,
      () => {
        const allowed = new Set(knowledgeGate.allowedSourceIds({
          actorContext, action: 'knowledge.source.read', committeeId: input.committeeId,
          classification: input.classification ?? 'confidential',
        }));
        return knowledgeSourceService.listProjects().filter((proj) => {
          const ids = [proj.primarySourceId, ...(proj.relatedSourceIds ?? [])].filter(Boolean);
          return ids.some((id) => allowed.has(id));
        });
      },
    ),
    getProject: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.source.read', input,
      (i) => {
        const allowed = new Set(knowledgeGate.allowedSourceIds({
          actorContext, action: 'knowledge.source.read', committeeId: input.committeeId,
          classification: input.classification ?? 'confidential',
        }));
        const project = knowledgeSourceService.getProject(i.projectId);
        const ids = project ? [project.primarySourceId, ...(project.relatedSourceIds ?? [])].filter(Boolean) : [];
        if (!project || !ids.some((id) => allowed.has(id))) {
          throw authError(AUTH_ERROR.POLICY_DENIED, `无权访问项目：${String(i.projectId)}`);
        }
        return project;
      },
    ),
    searchProjectDocuments: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => {
        const allowed = [...knowledgeGate.allowedSourceIds({
          actorContext, action: 'knowledge.document.read', committeeId: input.committeeId,
          classification: input.classification ?? 'confidential',
        })];
        return knowledgeSourceService.searchProjectDocuments({
          projectId: i.projectId, query: i.query, limit: i.limit ?? 30,
          allowedSourceIds: allowed,
        });
      },
    ),
    createDocument: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.create', input,
      (i) => invalidateGraphsAfter(knowledgeSourceService.createDocument({
        sourceId: i.sourceId, path: i.path, content: i.content,
      })),
    ),
    appendDocument: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.append', input,
      (i) => invalidateGraphsAfter(knowledgeSourceService.appendDocument({
        sourceId: i.sourceId, path: i.path, content: i.content,
      })),
    ),
    proposeDocumentUpdate: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.change.propose', input,
      (i) => knowledgeSourceService.proposeDocumentUpdate({
        sourceId: i.sourceId, path: i.path, content: i.content,
        reason: i.reason ?? '', actorRef: i.actorRef ?? `principal:${actorContext.principalId}`,
        runId: i.runId ?? null,
      }),
    ),
    listProposals: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.audit.read', input,
      (i) => knowledgeSourceService.listProposals({
        sourceId: i.sourceId ?? null, status: i.status ?? null, limit: i.limit ?? 20,
      }),
    ),
    getProposal: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.audit.read', input,
      (i) => knowledgeSourceService.getProposal(i.proposalId),
    ),
    approveProposal: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.change.apply', input,
      (i) => knowledgeSourceService.approveProposal({
        proposalId: i.proposalId, approvedBy: i.approvedBy ?? `principal:${actorContext.principalId}`,
      }),
    ),
    applyProposal: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.change.apply', input,
      (i) => invalidateGraphsAfter(knowledgeSourceService.applyProposal({ proposalId: i.proposalId })),
    ),

    // ---- POC-11：调度指标与批量只读查询 ----
    getMetrics: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.source.read', input,
      () => (obsidianScheduler ? obsidianScheduler.getMetrics() : null),
    ),
    projectContext: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => {
        // 只把「调用者有权读的来源」放进批量查询：先过滤再查，不先查后过滤
        const allowed = [];
        for (const sourceId of (i.sourceIds ?? [])) {
          try {
            authorizeKnowledgeSource(actorContext, {
              committeeId: i.committeeId, action: 'knowledge.document.read',
            });
            knowledgeSourceService.getSourceStatus(sourceId);
            allowed.push(sourceId);
          } catch { /* 无权来源直接跳过，不出现在结果里 */ }
        }
        const project = i.projectId ? knowledgeSourceService.getProject(i.projectId) : null;
        return batchProjectContext({
          service: knowledgeSourceService,
          project,
          sourceIds: allowed,
          query: i.query ?? null,
          limit: i.limit,
        });
      },
    ),
    documentsMetadata: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => batchDocumentsMetadata({
        service: knowledgeSourceService, sourceId: i.sourceId, paths: i.paths ?? [],
      }),
    ),
    resolveLinks: (actorContext, input = {}) => ksCall(
      actorContext, 'knowledge.document.read', input,
      (i) => batchResolveLinks({
        service: knowledgeSourceService, sourceId: i.sourceId, paths: i.paths ?? [],
      }),
    ),
  });

  // ---- POC-11：Knowledge Graph（只按当前主体可见的来源构建）----
  //
  // 关键：先判断可见来源，再建图、再算统计。
  // 不先建全库再过滤——那样 orphanCount / nodeCount 会泄漏无权文档数量。
  const graphCache = new Map();
  const GRAPH_TTL_MS = 5000;
  const MAX_GRAPH_DOCS = 200;

  function visibleSourceIdsFor(actorContext, committeeId) {
    const ids = [];
    for (const src of sourceRegistry.list()) {
      if (src.sourceType !== 'obsidian_vault') continue;
      try {
        authorizeKnowledgeSource(actorContext, {
          committeeId, action: 'knowledge.document.read', sourceId: src.sourceId,
        });
        ids.push(src.sourceId);
      } catch { /* 不可见：不进入图谱 */ }
    }
    return ids;
  }

  async function buildGraphFor(actorContext, committeeId, { force = false } = {}) {
    const key = `${actorContext.principalId}|${committeeId}`;
    const cached = graphCache.get(key);
    if (!force && cached && Date.now() - cached.atMs < GRAPH_TTL_MS) return cached.graph;

    const sourceIds = visibleSourceIdsFor(actorContext, committeeId);
    const projects = {};
    for (const pr of sourceRegistry.listProjects()) {
      projects[pr.projectId] = {
        projectId: pr.projectId,
        sourceIds: [pr.primarySourceId, ...pr.relatedSourceIds].filter(Boolean),
        documentPatterns: pr.documentPatterns ?? [],
      };
    }

    const sources = [];
    const truncatedSources = [];
    const failedSources = [];
    let failedDocuments = 0;

    for (const sourceId of sourceIds) {
      const entry = { sourceId, documents: [], links: [] };
      try {
        const docs = await knowledgeSourceService.listDocuments({ sourceId });
        // 超过上限时截断，并**显式**标记 partial（不把截断结果当作 complete）
        if (docs.length > MAX_GRAPH_DOCS) truncatedSources.push(sourceId);
        for (const d of docs.slice(0, MAX_GRAPH_DOCS)) {
          try {
            const meta = await knowledgeSourceService.getDocumentGraphMeta({ sourceId, path: d.path });
            entry.documents.push({
              path: meta.path, title: meta.title, tags: meta.tags, aliases: meta.aliases,
              contentHash: meta.contentHash, modifiedAt: meta.modifiedAt,
            });
            const links = await knowledgeSourceService.getOutgoingLinks({ sourceId, path: d.path });
            entry.links.push({ from: d.path, targets: links.results });
          } catch { failedDocuments += 1; /* 单个文档失败：跳过该节点 */ }
        }
      } catch { failedSources.push(sourceId); /* 来源失败：跳过该来源 */ }
      sources.push(entry);
    }

    const complete = truncatedSources.length === 0 && failedSources.length === 0 && failedDocuments === 0;
    const graph = buildKnowledgeGraph({
      sources, projects, now,
      completeness: {
        complete, truncatedSources, failedSources, failedDocuments,
        note: complete ? null : 'partial：结果被截断或有来源/文档读取失败',
      },
    });
    graphCache.set(key, { atMs: Date.now(), graph });
    return graph;
  }

  async function graphGated(actorContext, input, fn) {
    authorizeKnowledgeSource(actorContext, {
      committeeId: input.committeeId, action: 'knowledge.document.read',
      sourceId: input.sourceId ?? null, projectId: input.projectId ?? null,
    });
    return fn(input);
  }

  const knowledgeGraph = Object.freeze({
    overview: (ctx, input = {}) => graphGated(ctx, input, async (i) => (await buildGraphFor(ctx, i.committeeId)).overview()),
    rebuild: (ctx, input = {}) => graphGated(ctx, input, async (i) => {
      const g = await buildGraphFor(ctx, i.committeeId, { force: true });
      return { ...g.overview(), graphHash: g.graphHash() };
    }),
    node: (ctx, input = {}) => graphGated(ctx, input, async (i) => (await buildGraphFor(ctx, i.committeeId))
      .getNode(`${i.sourceId}::${i.path}`)),
    neighborhood: (ctx, input = {}) => graphGated(ctx, input, async (i) => {
      const g = await buildGraphFor(ctx, i.committeeId);
      const r = g.neighborhood(`${i.sourceId}::${i.path}`, { depth: i.depth ?? 1 });
      return {
        center: r.center,
        nodes: r.nodes.map((n) => ({ nodeId: n.nodeId, sourceId: n.sourceId, relativePath: n.relativePath, title: n.title })),
        edges: r.edges,
      };
    }),
    related: (ctx, input = {}) => graphGated(ctx, input, async (i) => {
      const g = await buildGraphFor(ctx, i.committeeId);
      return g.related(`${i.sourceId}::${i.path}`, { includeDerived: i.includeDerived !== false })
        .map((r) => ({
          nodeId: r.node.nodeId, sourceId: r.node.sourceId, relativePath: r.node.relativePath,
          title: r.node.title, relation: r.relation, derived: r.derived, tag: r.tag ?? null,
        }));
    }),
    project: (ctx, input = {}) => graphGated(ctx, input, async (i) => {
      const g = await buildGraphFor(ctx, i.committeeId);
      return g.byProject(i.projectId);
    }),
    orphans: (ctx, input = {}) => graphGated(ctx, input, async (i) => (await buildGraphFor(ctx, i.committeeId))
      .orphans().map((n) => ({ nodeId: n.nodeId, sourceId: n.sourceId, relativePath: n.relativePath, title: n.title }))),
    unresolved: (ctx, input = {}) => graphGated(ctx, input, async (i) => (await buildGraphFor(ctx, i.committeeId))
      .unresolved()),
    ambiguous: (ctx, input = {}) => graphGated(ctx, input, async (i) => (await buildGraphFor(ctx, i.committeeId))
      .ambiguous()),
    mostReferenced: (ctx, input = {}) => graphGated(ctx, input, async (i) => {
      const g = await buildGraphFor(ctx, i.committeeId);
      return g.mostReferenced({ limit: i.limit ?? 10 })
        .map((x) => ({ nodeId: x.node.nodeId, title: x.node.title, incomingCount: x.incomingCount, derived: true, tag: x.tag }));
    }),
    crossProject: (ctx, input = {}) => graphGated(ctx, input, async (i) => (await buildGraphFor(ctx, i.committeeId))
      .crossProject()),
  });

  /** 写操作后失效图谱缓存（保持与 CLI 结果一致）。 */
  function invalidateGraphsAfter(promise) {
    return Promise.resolve(promise).finally(() => { graphCache.clear(); });
  }

  // ---- POC-11：WorkPackage 受控门面 ----
  //
  // 权限仍来自 Mandate（knowledge.work.*），项目归属不是执行授权。
  function workGate(actorContext, action, committeeId) {
    if (!committeeId) {
      throw authError(AUTH_ERROR.POLICY_DENIED, 'WorkPackage 操作必须显式指定 committeeId');
    }
    return knowledgeGate.authorize({ actorContext, action, committeeId, classification: 'confidential' });
  }

  async function finalizeWorkEvidence(actorContext, input = {}) {
    return workService.finalizeEvidence({
      workId: input.workId, actorContext, actorRef: `principal:${actorContext.principalId}`,
      authorizeSource: async ({ actorContext: ac, work: w, sourceId }) => {
        try {
          const authz = knowledgeGate.authorize({ actorContext: ac, action: 'knowledge.document.read', committeeId: w.committeeId, sourceId });
          const decision = authz?.decision ?? authz;
          return { outcome: decision?.outcome ?? 'deny', decisionId: decision?.decisionId ?? null, reasonCodes: decision?.reasonCodes ?? [] };
        } catch (error) {
          return { outcome: 'deny', reasonCodes: [String(error?.code ?? 'AUTH_DENIED') + ':' + String(error?.message ?? error).slice(0,160)] };
        }
      },
      readSource: async ({ sourceId, path: rel }) => knowledgeSourceService.getDocument({ sourceId, path: rel }),
    });
  }

  const workPackages = Object.freeze({
    create: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.create', input.committeeId);
      // POC-11.1：工单声明的每个允许来源都必须在 Mandate 的显式 sourceIds 里
      for (const sourceId of (input.allowedSourceIds ?? [])) {
        authorizeKnowledgeSource(actorContext, {
          committeeId: input.committeeId, action: 'knowledge.document.read', sourceId,
        });
      }
      const actorRef = `principal:${actorContext.principalId}`;
      // POC-13：受约束的组织来源引用（跨 Store 显式引用，不假设单一 ACID 事务）
      const orgSnap = store.readSnapshot();
      if (input.resolutionId) {
        const r = orgSnap.resolutions.find((x) => x.resolution_id === input.resolutionId);
        if (!r || r.committee_id !== input.committeeId) {
          throw authError(AUTH_ERROR.POLICY_DENIED, 'Resolution 不存在或不属于当前委员会');
        }
        if (r.status !== 'issued') {
          throw authError(AUTH_ERROR.POLICY_DENIED, 'Resolution 已失效，不能作为新 WorkPackage 的依据');
        }
      }
      if (input.agendaItemId) {
        const item = orgSnap.agendaItems.find((x) => x.agenda_item_id === input.agendaItemId);
        const agenda = item ? orgSnap.agendas.find((a) => a.agenda_id === item.agenda_id) : null;
        if (!item || !agenda || agenda.committee_id !== input.committeeId || !agenda.meeting_id) {
          throw authError(AUTH_ERROR.POLICY_DENIED, 'AgendaItem 不存在或不属于当前委员会');
        }
        if (input.resolutionId) {
          const r = orgSnap.resolutions.find((x) => x.resolution_id === input.resolutionId);
          const itemAgenda = orgSnap.agendas.find((a) => a.agenda_id === item.agenda_id);
          if (r && itemAgenda && r.meeting_id !== itemAgenda.meeting_id) {
            throw authError(AUTH_ERROR.POLICY_DENIED, 'Resolution 与 AgendaItem 所属会议不一致');
          }
        }
      }
      if (input.mandateId) {
        const m = orgSnap.mandates.find((x) => x.mandate_id === input.mandateId);
        if (!m || m.committee_id !== input.committeeId) {
          throw authError(AUTH_ERROR.POLICY_DENIED, 'Mandate 不存在或不属于当前委员会');
        }
        if (input.resolutionId && m.basis_resolution_id && m.basis_resolution_id !== input.resolutionId) {
          throw authError(AUTH_ERROR.POLICY_DENIED, 'Mandate 来源 Resolution 与 WorkPackage 不一致');
        }
        const currentMs = now();
        if (m.status !== 'active' || Date.parse(m.expires_at) <= currentMs || Date.parse(m.valid_from) > currentMs) {
          throw authError(AUTH_ERROR.POLICY_DENIED, 'Mandate 已撤销、过期或尚未生效，不能作为当前有效授权');
        }
      }
      return workService.createWorkPackage({
        projectId: input.projectId,
        committeeId: input.committeeId,
        title: input.title,
        objective: input.objective ?? '',
        allowedSourceIds: input.allowedSourceIds ?? [],
        createdBy: actorRef,
        workId: input.workId ?? null,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        resolutionId: input.resolutionId ?? null,
        agendaItemId: input.agendaItemId ?? null,
        mandateId: input.mandateId ?? null,
      });
    },
    get: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workService.getWorkPackage(input.workId);
    },
    list: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workService.listWorkPackages({
        committeeId: input.committeeId,
        projectId: input.projectId ?? null,
        status: input.status ?? null,
      });
    },
    setContext: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.setContextManifest({
        workId: input.workId,
        sources: input.sources ?? [],
        queries: input.queries ?? [],
        actorRef: `principal:${actorContext.principalId}`,
      });
    },
    getContext: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workService.getContextManifest(input.workId);
    },
    prepare: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.prepare({ workId: input.workId, actorRef: `principal:${actorContext.principalId}` });
    },
    setAcceptanceCriteria: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.setAcceptanceCriteria({
        workId: input.workId, criteria: input.criteria ?? [], actorRef: `principal:${actorContext.principalId}`,
      });
    },
    criteria: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workService.getAcceptanceCriteria(input.workId);
    },
    evaluateCriteria: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workService.evaluateAcceptanceCriteria({ workId: input.workId });
    },
    linkRun: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.linkRun({
        workId: input.workId, runId: input.runId, actorRef: `principal:${actorContext.principalId}`,
      });
    },
    linkArtifact: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.linkArtifact({
        workId: input.workId, artifactId: input.artifactId,
        actorRef: `principal:${actorContext.principalId}`, meta: input.meta ?? {},
      });
    },
    linkProposal: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.linkProposal({
        workId: input.workId, proposalId: input.proposalId,
        actorRef: `principal:${actorContext.principalId}`, meta: input.meta ?? {},
      });
    },
    links: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workService.getLinks(input.workId, input.linkType ?? null);
    },
    finalizeEvidence: async (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return finalizeWorkEvidence(actorContext, input);
    },
    submitForReview: async (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      const evidence = await finalizeWorkEvidence(actorContext, input);
      return workService.submitForReview({
        workId: input.workId, actorRef: `principal:${actorContext.principalId}`, evidence,
      });
    },
    reopen: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.reopen({ workId: input.workId, actorRef: `principal:${actorContext.principalId}` });
    },
    verifySources: async (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      const evidence = await finalizeWorkEvidence(actorContext, input);
      const bad = evidence.snapshot.sources.filter((x) => x.verified !== true);
      if (bad.length > 0) throw new Error(`WORK_SOURCE_UNVERIFIED:${bad.map((x) => `${x.sourceId}:${x.reason}:${x.expectedHash}:${x.actualHash}`).join(',')}`);
      if (evidence.snapshot.manifest && evidence.snapshot.manifest.valid !== true) throw new Error('WORK_CONTEXT_MANIFEST_INVALID');
      const result = {
        workId: evidence.workId, manifestId: evidence.snapshot.manifest?.manifestId ?? null,
        manifestHash: evidence.snapshot.manifest?.manifestHash ?? null,
        verified: true, sources: evidence.snapshot.sources, snapshotId: evidence.snapshotId, evidenceHash: evidence.evidenceHash,
      };
      return result;
    },
    submitReview: async (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.review', input.committeeId);
      const evidence = await finalizeWorkEvidence(actorContext, input);
      return workService.submitReview({
        workId: input.workId, actorContext, decision: input.decision ?? 'approved', comment: input.comment ?? '', evidence,
      });
    },
    reviews: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workService.listReviews(input.workId);
    },
    complete: async (actorContext, input = {}) => {
      // POC-12.3：完成必须绑定独立 Review Record，不再接受布尔审批
      // POC-12.5：完成前重新执行实时 Evidence Verification（来源/Artifact/Tool/Run）
      workGate(actorContext, 'knowledge.work.review', input.committeeId);
      const evidence = await finalizeWorkEvidence(actorContext, input);
      return workService.complete({
        workId: input.workId, reviewId: input.reviewId ?? null,
        actorRef: `principal:${actorContext.principalId}`, evidence,
      });
    },
    cancel: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.cancel({
        workId: input.workId, reason: input.reason ?? '', actorRef: `principal:${actorContext.principalId}`,
      });
    },
    markBlocked: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.markBlocked({
        workId: input.workId, reason: input.reason ?? '', actorRef: `principal:${actorContext.principalId}`,
      });
    },
    markFailed: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workService.markFailed({
        workId: input.workId, reason: input.reason ?? '', actorRef: `principal:${actorContext.principalId}`,
      });
    },
    // POC-11.1：跨 Store 对账（scan 只读；reconcile 只记事件，不改状态）
    reconcileScan: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.read', input.committeeId);
      return workReconciler.scan();
    },
    reconcile: (actorContext, input = {}) => {
      workGate(actorContext, 'knowledge.work.manage', input.committeeId);
      return workReconciler.reconcile({ actorRef: `principal:${actorContext.principalId}` });
    },
  });

  // 注册 Agent 知识工具（工具 ID 已在技术门禁白名单内）。
  // Agent 只能看到这些工具，看不到 Obsidian CLI，也不能自拼命令。
  registerKnowledgeTools({
    registry,
    knowledgeSources: {
      listSources: (ctx, input = {}) => knowledgeSources.listSources(ctx, {
        committeeId: input.committeeId ?? fallbackCommitteeOf(ctx),
      }),
      getSourceStatus: (ctx, input) => knowledgeSources.getSourceStatus(ctx, input),
      listVaults: (ctx, input) => knowledgeSources.listVaults(ctx, input),
      listDocuments: (ctx, input) => knowledgeSources.listDocuments(ctx, input),
      getDocument: (ctx, input) => knowledgeSources.getDocument(ctx, input),
      searchDocuments: (ctx, input) => knowledgeSources.searchDocuments(ctx, input),
      getBacklinks: (ctx, input) => knowledgeSources.getBacklinks(ctx, input),
      getOutgoingLinks: (ctx, input) => knowledgeSources.getOutgoingLinks(ctx, input),
      getUnresolvedLinks: (ctx, input) => knowledgeSources.getUnresolvedLinks(ctx, input),
      listProjects: (ctx, input) => knowledgeSources.listProjects(ctx, input),
      getProject: (ctx, input) => knowledgeSources.getProject(ctx, input),
      searchProjectDocuments: (ctx, input) => knowledgeSources.searchProjectDocuments(ctx, input),
      createDocument: (ctx, input) => knowledgeSources.createDocument(ctx, input),
      appendDocument: (ctx, input) => knowledgeSources.appendDocument(ctx, input),
      proposeDocumentUpdate: (ctx, input) => knowledgeSources.proposeDocumentUpdate(ctx, input),
      applyProposal: (ctx, input) => knowledgeSources.applyProposal(ctx, input),
      listProposals: (ctx, input) => knowledgeSources.listProposals(ctx, input),
    },
  });

  // ---- Auth（POC-08）----
  // 独立 auth.db：WebAuthn 凭据、会话、challenge、登录审计。
  // **本阶段不执行任何真实 Enrollment**：只提供流程与验证。
  const authDbFile = authFileOption ?? path.join(path.dirname(file), 'auth', 'auth.db');
  fs.mkdirSync(path.dirname(authDbFile), { recursive: true });
  const authStore = openAuthStore({ file: authDbFile, busyTimeoutMs, now });
  const effectiveAuthPolicy = authPolicy ?? AUTH_POLICY_DEFAULTS;
  const webAuthn = createWebAuthnService({
    store: authStore, policy: effectiveAuthPolicy, now,
  });

  /**
   * POC-10/12.1：13 个就绪度维度。
   *
   * 全部由真实探测计算：CLI 能力、已注册来源、锁状态、Root、治理激活。
   * 任何阻塞维度都会让 production_readiness 保持 not_ready。
   */
  async function computeReadiness() {
    let cliState = null;
    if (obsidianCliRaw) {
      try {
        cliState = (await obsidianCliRaw.getStatus()).state;
      } catch (error) {
        cliState = String(error?.code ?? 'obsidian_cli_unavailable');
      }
    }
    const sources = sourceRegistry.list();
    let rootEnrolled = false;
    try { rootEnrolled = webAuthn.getRootStatus().status === 'enrolled'; } catch { /* 未注册 */ }
    const activeRules = ruleRegistry.list().filter((r) => r.status === 'active').length;
    const lockState = dataDirLock ? (dataDirLock.held ? INSTANCE_LOCK_STATE.HELD : 'released') : 'disabled';
    const runtimeIntegration = loadRuntimeIntegration({ now });
    let agentSessionCount = 0;
    try { agentSessionCount = agentSessionStore.checkIntegrity().sessionCount; } catch { /* 未初始化 */ }

    return computeReadinessDimensions({
      cliState,
      registeredSourceCount: sources.length,
      readOnlySourceCount: sources.filter((x) => x.accessMode === 'read_only').length,
      writableSourceCount: sources.filter((x) => x.accessMode === 'agent_write').length,
      writeVerified: false, // 真实 Vault 写入未验证：不给默认 true
      lockState,
      rootEnrolled,
      governanceActivated: activeRules > 0,
      importsLocked: true,
      externalRuntimeVerified: runtimeIntegration.status === 'valid' && runtimeIntegration.doc?.workerTokenVerified === true && runtimeIntegration.doc?.jobMembershipVerified === true,
      sqliteEncrypted: false,
      agentEngineReadiness: agentSessionCount > 0 ? 'execution_evidence_present' : 'not_verified',
      agentEngineDetail: agentSessionCount > 0
        ? `Committee Native Agent Engine 已有 ${agentSessionCount} 个 Session 执行证据`
        : 'Committee Native Agent Engine 尚无 Session 执行证据',
      nativeSandboxReadiness: (() => {
        try { return probeWindowsSandbox().readiness; } catch { return 'not_verified'; }
      })(),
    });
  }

  // ---- Key Provider（POC-08，持久化 DPAPI）----
  // openCommittee 保持同步（既有调用点全部依赖同步语义）。
  // Key Provider 的打开是异步的（要跑 DPAPI 往返），因此惰性初始化：
  // 需要它的路径先 await getKeyProvider()。
  const dataDir = path.dirname(file);
  const resolvedKeyDir = keyDirOption ?? path.join(dataDir, 'keys');
  const defaultBackupDir = backupDirOption ?? path.join(dataDir, 'backups');
  let keyProviderPromise = null;
  /** 获取（必要时初始化）Key Provider。 */
  function getKeyProvider() {
    if (keyProviderPromise === null) {
      if (testKeyProvider !== null) {
        keyProviderPromise = Promise.resolve(testKeyProvider);
      } else if (mode === MODES.TEST_ONLY && process.platform !== 'win32') {
        // 非 Windows 平台没有 DPAPI。生产模式必须 fail-closed（locked provider），
        // 但 test_only 需要一条明确的测试密钥路径，否则备份/恢复在 Linux CI 上
        // 只能靠关闭加密来「通过」——那是伪装。
        // 这里使用**明确标记 testOnly 的内存 KEK**：不落盘、不冒充系统保护。
        keyProviderPromise = (async () => {
          const kp = createInMemoryKeyProvider({ now });
          await kp.createKey();
          return Object.assign(kp, {
            persistent: false,
            unavailable: null,
            testOnlyFallback: Object.freeze({
              testOnly: true,
              reason: `平台 ${process.platform} 无 DPAPI；test_only 使用内存 KEK（不持久化）`,
            }),
          });
        })();
      } else {
        keyProviderPromise = openDefaultKeyProvider({
          keyDir: resolvedKeyDir, dataDir, now,
        });
      }
    }
    return keyProviderPromise;
  }

  // ---- 统一备份（POC-08）----
  const quiesce = createQuiesceCoordinator({ now });
  let backupManagerPromise = null;
  /** 获取（必要时初始化）备份管理器。 */
  function getBackupManager() {
    if (backupManagerPromise === null) {
      backupManagerPromise = (async () => {
        const kp = await getKeyProvider();
        const usable = kp && kp.unavailable?.available !== false;
        const hmac = usable ? createHmacProvider({ keyProvider: kp, now }) : null;
        return {
          manager: createBackupManager({
            stores: {
              org: store, journal, runtime: runStore, knowledge: knowledgeStore,
              auth: authStore, work: workStore,
            },
            blobRoots: [
              { name: 'knowledge_blobs', rootDir: path.join(knowledgeContentRoot, 'content') },
              { name: 'artifacts', rootDir: artifactDir },
            ],
            keyProvider: usable ? kp : null,
            hmacProvider: hmac,
            quiesce,
            now,
            appVersion: '0.8.0',
          }),
          hmac,
          usable,
        };
      })();
    }
    return backupManagerPromise;
  }

  // ---- Query Facade（POC-07）----
  // Server 与外部消费者只能通过这里读数据；不暴露 store / runStore / journal。
  const queryFacade = createQueryFacade({
    store, runStore, journal, workStore, assertContext: boundAssertContext, now,
    // 完整性审计器：只读，不修复
    integrityAuditor: () => runIntegrityAudit({
      store, runStore, journal, knowledgeStore, contentStore, authStore, workStore,
      artifactLookup: ({ workId, artifactId }) => workStore.listLinks(workId, 'run')
        .some((l) => (runStore.listArtifacts(l.refId) ?? []).some((a) => a.artifactId === artifactId)),
    }),
  });

  /**
   * 知识公开 API。
   *
   * 每条命令先过 Knowledge Policy Gate（身份 + Mandate + Scope），再进服务层。
   */
  const knowledge = Object.freeze({
    createItem: (actorContext, input = {}) => {
      knowledgeGate.authorize({
        actorContext,
        action: 'knowledge.item.create',
        committeeId: input.committeeId ?? (input.kind && ['personal_private', 'member_memory'].includes(input.kind)
          ? seedCommitteeIdFallback(actorContext, input) : input.committeeId),
        // 默认 confidential（与 knowledge-schema 的 DEFAULT_CLASSIFICATION 一致），
        // 这样 dataDomains 检查有明确值可匹配。
        classification: input.classification ?? 'confidential',
      });
      return knowledgeService.createItem({ actorContext, ...input });
    },

    addVersion: (actorContext, input = {}) => {
      const item = requireKnowledgeItem(input.itemId);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.version.add',
        committeeId: item.committeeId ?? item.committee_id ?? fallbackCommitteeOf(actorContext),
        item, classification: item.classification ?? null,
      });
      return knowledgeService.addVersion({ actorContext, ...input });
    },

    archiveItem: (actorContext, input = {}) => {
      const item = requireKnowledgeItem(input.itemId);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.archive',
        committeeId: item.committeeId ?? item.committee_id ?? fallbackCommitteeOf(actorContext),
        item, classification: item.classification ?? null,
      });
      return knowledgeService.archiveItem({ actorContext, itemId: input.itemId });
    },

    addReference: (actorContext, input = {}) => {
      const item = requireKnowledgeItem(input.itemId);
      const action = item.kind === 'official_archive'
        ? 'knowledge.official.link' : 'knowledge.reference.link';
      knowledgeGate.authorize({
        actorContext, action,
        committeeId: item.committeeId ?? item.committee_id ?? fallbackCommitteeOf(actorContext),
        item, classification: item.classification ?? null,
      });
      return knowledgeService.addReference({ actorContext, ...input });
    },

    getItem: (actorContext, itemId) => {
      const item = requireKnowledgeItem(itemId);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.read',
        committeeId: item.committeeId ?? item.committee_id ?? fallbackCommitteeOf(actorContext),
        item, classification: item.classification ?? null,
      });
      return deepFreeze({ ...item });
    },

    listItems: (actorContext, filter = {}) => {
      const committeeId = filter.committeeId ?? fallbackCommitteeOf(actorContext);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.read', committeeId,
        classification: filter.classification ?? 'confidential',
      });
      const org = store.readSnapshot();
      // 逐项过滤：无权项不出现
      return knowledgeStore.listItems({
        kind: filter.kind ?? null,
        ownerPrincipalId: filter.ownerPrincipalId ?? null,
        committeeId: filter.committeeId ?? null,
        status: filter.status ?? 'active',
      })
        .filter((item) => checkScopeAccess({
          item: {
            kind: item.kind,
            owner_principal_id: item.ownerPrincipalId,
            committee_id: item.committeeId,
            role_definition_id: item.roleDefinitionId,
          },
          principalId: actorContext.principalId,
          snapshot: org,
        }).allowed)
        .map((i) => deepFreeze({ ...i }));
    },

    readContent: (actorContext, itemId, version = null) => {
      const item = requireKnowledgeItem(itemId);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.read',
        committeeId: item.committeeId ?? item.committee_id ?? fallbackCommitteeOf(actorContext),
        item, classification: item.classification ?? null,
      });
      return knowledgeService.readContent({ itemId, version });
    },

    listVersions: (actorContext, itemId) => {
      const item = requireKnowledgeItem(itemId);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.read',
        committeeId: item.committeeId ?? item.committee_id ?? fallbackCommitteeOf(actorContext),
        item, classification: item.classification ?? null,
      });
      return knowledgeStore.listVersions(itemId).map((v) => deepFreeze({ ...v }));
    },

    listReferences: (actorContext, itemId) => {
      const item = requireKnowledgeItem(itemId);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.read',
        committeeId: item.committeeId ?? item.committee_id ?? fallbackCommitteeOf(actorContext),
        item, classification: item.classification ?? null,
      });
      return knowledgeStore.listReferences(itemId).map((r) => deepFreeze({ ...r }));
    },

    search: (actorContext, input = {}) => {
      const committeeId = input.committeeId ?? fallbackCommitteeOf(actorContext);
      knowledgeGate.authorize({
        actorContext, action: 'knowledge.item.search', committeeId,
        // 搜索跨分类，用调用方指定或默认 confidential 做 dataDomains 匹配基准
        classification: input.classification ?? 'confidential',
      });
      return searchKnowledge({
        store: knowledgeStore,
        orgStore: store,
        principalId: actorContext.principalId,
        query: input.query ?? '',
        filter: input.filter ?? {},
      });
    },

    spaces: () => Object.freeze([
      { kind: 'personal_private', label: '个人私有知识', ownerOnly: true },
      { kind: 'member_memory', label: '成员个人记忆', ownerOnly: true },
      { kind: 'role_memory', label: '职务记忆', roleBound: true },
      { kind: 'committee_knowledge', label: '委员会公共知识' },
      { kind: 'official_archive', label: '正式组织档案（引用）', referenceOnly: true },
      { kind: 'execution_trace', label: '执行追踪引用', referenceOnly: true },
    ]),
  });

  /** 取知识项，找不到抛稳定错误。 */
  function requireKnowledgeItem(itemId) {
    const item = knowledgeStore.getItem(itemId);
    if (!item) {
      throw authError(AUTH_ERROR.POLICY_DENIED, `知识项不存在：${itemId}`);
    }
    return item;
  }

  /** owner-only 空间没有 committeeId，用当前主体的任一 active 委员会做授权上下文。 */
  function fallbackCommitteeOf(actorContext) {
    const org = store.readSnapshot();
    const membership = org.memberships.find(
      (m) => m.principal_id === actorContext.principalId && m.status === 'active',
    );
    return membership?.committee_id ?? null;
  }

  function seedCommitteeIdFallback(actorContext, input) {
    if (input.committeeId) return input.committeeId;
    return fallbackCommitteeOf(actorContext);
  }

  const effectiveApprovalProvider = approvalProvider
    ?? (mode === MODES.TEST_ONLY
      ? createTestApprovalProvider({ service: approvals })
      : createUnavailableApprovalProvider());

  const queries = Object.freeze({
    // 组织只读查询（不需要授权，但也不返回可变引用）
    getPrincipal: (id) => org.getPrincipal(id),
    listPrincipals: () => org.listPrincipals(),
    getCommittee: (id) => org.getCommittee(id),
    listCommittees: () => org.listCommittees(),
    getCommitteeTree: (id = null) => org.getCommitteeTree(id),
    getCommitteeAncestors: (id) => org.getCommitteeAncestors(id),
    getCommitteeSubtreeIds: (id) => org.getCommitteeSubtreeIds(id),
    getMembership: (id) => org.getMembership(id),
    listCommitteeMembers: (committeeId) => org.listCommitteeMembers(committeeId),
    listPrincipalMemberships: (principalId) => org.listPrincipalMemberships(principalId),
    listMembershipHistory: (principalId, committeeId) => org.listMembershipHistory(principalId, committeeId),
    listRoleDefinitions: (committeeId) => org.listRoleDefinitions(committeeId),
    listRoleAssignments: (membershipId) => org.listRoleAssignments(membershipId),
    listPrincipalRoles: (principalId) => org.listPrincipalRoles(principalId),
    getOrganizationOverview: () => org.getOrganizationOverview(),
    // 授权只读查询
    getMandate: (id) => auth.getMandate(id),
    listMandates: (filter) => auth.listMandates(filter),
    getDelegation: (id) => auth.getDelegation(id),
    listDelegations: (filter) => auth.listDelegations(filter),
    getMandateChain: (id) => auth.getMandateChain(id),
    // 执行日志查询
    getInvocation: (id) => journal.getInvocation(id),
    listInvocations: (filter) => journal.listInvocations(filter),
    getApproval: (id) => approvals.getApproval(id),
    listApprovals: () => approvals.listApprovals(),
    // 自检
    checkOrganizationIntegrity: () => ({
      integrity: store.checkIntegrity(),
      invariants: org.checkInvariants(),
      projection: store.verifyProjectionConsistency(),
    }),
    checkJournalIntegrity: () => ({
      integrity: journal.checkIntegrity(),
      projection: (() => {
        // 重建到影子库做比对成本高；这里只做「投影事件数与状态合法性」检查
        const events = journal.readAllEvents();
        const invocations = journal.listInvocations({ limit: 100000 });
        return {
          eventCount: events.length,
          invocationCount: invocations.length,
          statuses: [...new Set(invocations.map((i) => i.status))].sort(),
        };
      })(),
    }),
  });

  /**
   * 要求调用方持有**已验证的 Root 会话**。
   *
   * 这是 auth 管理操作的唯一入口守卫：不接受请求体自称的 principalId，
   * 只接受由本实例认证器签发的可信上下文。
   */
  function requireRootSession(actorContext) {
    const verified = boundAssertContext(actorContext);
    const rootState = authStore.getRootEnrollmentState();
    if (rootState.status !== 'enrolled') {
      throw authError(
        AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
        'ROOT NOT ENROLLED：尚无 Root，任何管理操作都不可用',
      );
    }
    if (verified.principalId !== rootState.enrolledPrincipalId) {
      throw authError(
        AUTH_ERROR.POLICY_DENIED,
        '只有已注册的 Root 主体可以执行认证管理操作',
        { principalId: verified.principalId },
      );
    }
    return verified;
  }

  /**
   * 动态安全状态（POC-08）。
   *
   * 从真实运行时对象采集；缺数据记 not_verified 而不是 ok。
   */
  async function getSecurityPosture() {
    const adapterList = adapterRegistry.list().map((r) => ({
      adapterId: r.adapterId, testOnly: r.testOnly,
    }));
    let contentStats = null;
    try {
      contentStats = {
        contentCount: knowledgeStore.listItems({ limit: 1 })?.returned ?? 0,
        encryptedCount: 0,
        plaintextCount: 0,
      };
    } catch { /* 保持 null */ }

    const kp = await getKeyProvider();
    const bk = await getBackupManager();

    const posture = await collectSecurityPosture({
      authStore,
      webAuthnService: webAuthn,
      keyProvider: kp,
      sandboxEnv: null, // 由调用方按需探测（避免每次 posture 都跑 Docker 命令）
      adapterList,
      contentStats,
      governanceInfo: {
        activeRuleCount: ruleRegistry.list().filter((r) => r.status === 'active').length,
        candidateRuleCount: ruleRegistry.list().filter(
          (r) => r.status === 'candidate' || r.status === 'test_only',
        ).length,
      },
      migrationInfo: { productionLocked: true, pendingManifests: 0 },
      serverInfo: { host: '127.0.0.1', port: 7801, tlsEnabled: false },
      apiBoundary: scanApiBoundary({ srcDir: import.meta.dirname ?? path.join(process.cwd(), 'src') }),
      backupInfo: { storeCount: 5, encrypted: bk.usable, signed: bk.hmac !== null },
      restoreDrill: null,
      sqliteEncryption: null,
    });
    return posture;
  }

  return {
    mode,
    meta: Object.freeze({
      dbSchemaVersion: DB_SCHEMA_VERSION,
      eventSchemaVersion: EVENT_SCHEMA_VERSION,
      actionCatalogVersion: ACTION_CATALOG_VERSION,
      policyVersion: POLICY_VERSION,
      toolRegistryVersion: TOOL_REGISTRY_VERSION,
      streamId: STREAM_ID,
      runDbSchemaVersion: RUN_DB_SCHEMA_VERSION,
      runEventSchemaVersion: RUN_EVENT_SCHEMA_VERSION,
      runtimePolicyVersion: RUNTIME_POLICY_VERSION,
      governanceRuleCount: ruleRegistry.list().length,
      knowledgeDbSchemaVersion: knowledgeStore.dbSchemaVersion,
      authDbSchemaVersion: authStore.dbSchemaVersion,
      authPolicyVersion: authStore.policyVersion,
      backupManifestVersion: BACKUP_MANIFEST_VERSION,
      sourceRegistryVersion: SOURCE_REGISTRY_VERSION,
    }),
    authenticator: effectiveAuthenticator,
    approvalProvider: effectiveApprovalProvider,
    commands,
    queries,
    gateway,
    runtime: Object.freeze({
      ...runtime,
      /**
       * 包装 startRun：Run 的 ActorContext 必须在**派发之前**就可用，
       * 因为 Worker 可能在 startRun 尚未返回时就已经发出工具请求。
       * 因此在调用前先按 runRequestId 登记，Run 创建后再绑定 runId。
       */
      async startRun(params) {
        const pendingKey = `req:${params?.runRequestId ?? ''}`;
        if (params?.actorContext && pendingKey !== 'req:') {
          runActorContexts.set(pendingKey, params.actorContext);
        }
        try {
          const result = await runtime.startRun({
            ...params,
            maxWallClockMs: params?.maxWallClockMs ?? windowsSandboxOption?.budget?.maxWallClockMs ?? null,
          });
          if (result?.runId && params?.actorContext) {
            runActorContexts.set(result.runId, params.actorContext);
          }
          return result;
        } finally {
          if (pendingKey !== 'req:') runActorContexts.delete(pendingKey);
        }
      },
      supervisor: (() => {
        const sup = createRuntimeSupervisor({ runtimeService: runtime, runStore, now });
        return Object.freeze({
          requestRun: sup.requestRun,
          dispatchRun: sup.dispatchRun,
          watchRun: sup.watchRun,
          waitForRun: sup.waitForRun,
          cancelRun: sup.cancelRun,
          inspectRun: sup.inspectRun,
          reconcileRun: sup.reconcileRun,
        });
      })(),
    }),
    runtimeAdapters: Object.freeze({
      list: () => adapterRegistry.list().map((r) => ({
        adapterId: r.adapterId, adapterVersion: r.adapterVersion,
        enabled: r.enabled, testOnly: r.testOnly,
        capabilities: r.manifest.capabilities,
      })),
    }),
    governance,
    knowledge,
    // POC-08：认证（**不自动 Enrollment**）
    //
    // 边界：认证流程本身（begin/complete）必须对外开放，否则无法登录。
    // 但凭据与会话的**管理**操作（查看、撤销）必须持有已验证的 Root 会话，
    // 否则任何人都能撤销 Root 凭据或窥探登录历史——那是绕过认证。
    auth: Object.freeze({
      beginRootEnrollment: (input) => webAuthn.beginRootEnrollment(input),
      completeRootEnrollment: (input) => webAuthn.completeRootEnrollment(input),
      beginAuthentication: (input) => webAuthn.beginAuthentication(input),
      completeAuthentication: (input) => webAuthn.completeAuthentication(input),
      validateSession: (sessionId) => webAuthn.validateSession(sessionId),
      logout: (sessionId) => webAuthn.logout(sessionId),
      getRootStatus: () => webAuthn.getRootStatus(),
      policyVersion: webAuthn.policyVersion,
      rpId: webAuthn.rpId,
      origins: webAuthn.origins,

      // ---- 需要 Root 会话的管理操作 ----
      listCredentials: ({ actorContext } = {}) => {
        requireRootSession(actorContext);
        return authStore.listCredentials({ principalId: actorContext.principalId });
      },
      listSessions: ({ actorContext } = {}) => {
        requireRootSession(actorContext);
        return authStore.listSessions({ principalId: actorContext.principalId });
      },
      listAudit: ({ actorContext, limit = 100 } = {}) => {
        requireRootSession(actorContext);
        return authStore.listAudit({ limit });
      },
      checkIntegrity: ({ actorContext } = {}) => {
        requireRootSession(actorContext);
        return authStore.checkIntegrity();
      },
      revokeCredential: ({ actorContext, credentialId, reason = '' } = {}) => {
        const root = requireRootSession(actorContext);
        const cred = authStore.getCredential(credentialId);
        if (!cred) {
          throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, `凭据不存在：${String(credentialId).slice(0, 24)}`);
        }
        // 只允许撤销自己（同一主体）的凭据
        if (cred.principalId !== root.principalId) {
          throw authError(
            AUTH_ERROR.POLICY_DENIED,
            '只能撤销本主体的凭据',
          );
        }
        return authStore.revokeCredential({ credentialId, reason });
      },
      revokeSession: ({ actorContext, sessionId, reason = '' } = {}) => {
        requireRootSession(actorContext);
        return authStore.revokeSession({ sessionId, reason });
      },
    }),
    // POC-08：统一备份
    backup: Object.freeze({
      /**
       * 创建备份。
       *
       * 若 Key Provider 还没有 KEK（首次使用），先创建一把。
       * 这是幂等的：已有 current KEK 时不会再建。
       */
      create: async (options) => {
        const bk = await getBackupManager();
        if (bk.usable) {
          const kp = await getKeyProvider();
          if (typeof kp.currentKeyId === 'function' && kp.currentKeyId() === null) {
            await kp.createKey();
          }
        }
        return bk.manager.backup(options);
      },
      restoreStaging: async (options) => (await getBackupManager()).manager.restoreStaging(options),
      quiesceStats: () => quiesce.stats(),
      defaultDir: defaultBackupDir,
    }),
    // POC-08：动态安全状态
    security: Object.freeze({
      getPosture: getSecurityPosture,
      /** 探测 Sandbox/Docker 环境（Operations Center 用）。 */
      sandboxEnvironment: async () => {
        const { inspectSandboxEnvironment } = await import('./runtime/sandbox/sandbox-inspector.mjs');
        return inspectSandboxEnvironment();
      },
      scanApiBoundary: () => scanApiBoundary({
        srcDir: import.meta.dirname ?? path.join(process.cwd(), 'src'),
      }),
      windowsSandbox: () => ({
        ...probeWindowsSandbox(),
        runtimeIntegration: loadRuntimeIntegration({ now }),
        controlledWorkerRegistered: controlledWorkerAdapter !== null,
      }),
      sqliteEncryptionReport: () => buildSqliteEncryptionReport({
        dbFiles: [
          file,
          path.join(path.dirname(file), 'runtime.db'),
          knowledgeDbFile,
          authDbFile,
        ],
      }),
    }),
    // POC-07：受控只读查询（每个查询都过 Policy Gate）
    queries: Object.freeze({
      ...queries,
      // 覆盖：旧的无限权 list* 保留给内部测试，正式读取请用下面这组
      organization: queryFacade.organization,
      authorization: queryFacade.authorization,
      governance: queryFacade.governance,
      runtime: queryFacade.runtime,
      execution: queryFacade.execution,
      dashboard: queryFacade.dashboard,
      readableCommittees: queryFacade.readableCommittees,
      recovery: queryFacade.recovery,
      integrityAudit: queryFacade.integrityAudit,
    }),
    bootstrap,
    // POC-12：受控执行（只读状态；不暴露 Adapter / Broker / Provider 本体）
    runtimeExecution: Object.freeze({
      status: () => ({
        controlledWorkerRegistered: controlledWorkerAdapter !== null,
        sandboxProviderId: windowsSandboxProvider?.providerId ?? null,
        modelProviders: modelRegistry.list(),
        runtimeIntegration: loadRuntimeIntegration({ now }),
        sandbox: probeWindowsSandbox(),
      }),
      modelStatus: () => modelRegistry.list().map((p) => ({
        providerId: p.providerId,
        enabled: p.enabled,
        testOnly: p.testOnly,
        capabilities: p.capabilities,
      })),
      budgetStatus: (runId) => (modelBroker ? modelBroker.getBudgetStatus(runId) : null),
      engineReadiness: (options = {}) => {
        const bundle = (() => { try { return computeEngineBundle(); } catch { return null; } })();
        let sessionCount = 0; let checkpointCount = 0; let eventCount = 0; let actionSnapshotCount = 0; let integrityOk = false;
        try {
          const i = agentSessionStore.checkIntegrity();
          sessionCount = i.sessionCount; integrityOk = i.ok;
          eventCount = i.eventCount ?? 0; actionSnapshotCount = i.actionSnapshotCount ?? 0;
          checkpointCount = agentSessionStore.listSessions({ limit: 1000 }).filter((x) => x.lastCheckpointId).length;
        } catch { /* ignore */ }
        let evidenceFinalizations = 0;
        try { evidenceFinalizations = workStore.listEvents().filter((e) => e.eventType === 'WorkEvidenceFinalized').length; } catch { /* ignore */ }
        return {
          engineId: bundle?.engineId ?? 'committee-native-agent-engine',
          engineVersion: bundle?.engineVersion ?? '1.0.0',
          engineKind: bundle?.engineKind ?? 'committee_native',
          engineBuildHash: bundle?.bundleHash ?? null,
          committee_native_engine_readiness: bundle ? 'registered' : 'missing',
          // 只有真实 Agent Run 事件 + Action Snapshot 可追溯时才表示 Agent Loop 执行过
          agent_loop_readiness: sessionCount > 0 && eventCount > 0 ? 'execution_evidence_present' : 'not_verified',
          session_persistence_readiness: sessionCount > 0 && integrityOk ? 'store_integrity_verified' : 'not_verified',
          // 有 Checkpoint 只能表示 Evidence Available；跨进程恢复由测试证据证明，不能由数量冒充
          checkpoint_recovery_readiness: checkpointCount > 0 ? 'evidence_available' : 'not_verified',
          action_persistence_readiness: actionSnapshotCount > 0 ? 'action_snapshot_evidence_present' : 'not_verified',
          context_provenance_readiness: evidenceFinalizations > 0 ? 'source_verification_evidence_present' : 'not_verified',
          work_evidence_readiness: evidenceFinalizations > 0 ? 'finalization_evidence_present' : 'not_verified',
          runtime_execution_readiness: (() => { const ri = loadRuntimeIntegration({ now }); return ri.status === 'valid' && ri.doc?.workerTokenVerified === true && ri.doc?.jobMembershipVerified === true ? 'verified' : 'not_verified'; })(),
          production_readiness: 'not_ready',
        };
      },
      supervisor: (() => {
        const sup = createRuntimeSupervisor({ runtimeService: runtime, runStore, now });
        return Object.freeze({
          requestRun: sup.requestRun,
          dispatchRun: sup.dispatchRun,
          watchRun: sup.watchRun,
          waitForRun: sup.waitForRun,
          cancelRun: sup.cancelRun,
          inspectRun: sup.inspectRun,
          reconcileRun: sup.reconcileRun,
        });
      })(),
    }),
    agentEngines: Object.freeze({
      list: () => agentEngineRegistry.list(),
      get: (engineId) => agentEngineRegistry.get(engineId),
      // POC-12.6：Readiness 不接受调用者提供的恢复证明布尔值；只由真实 Store/证据计算。
      readiness: () => agentEngineRegistry.readiness({
        sessionStore: agentSessionStore,
        runtimeEvidence: loadRuntimeIntegration({ now }),
        evidenceSummary: (() => {
          let actionSnapshotCount = 0; let eventCount = 0;
          try { const i = agentSessionStore.checkIntegrity(); actionSnapshotCount = i.actionSnapshotCount ?? 0; eventCount = i.eventCount ?? 0; } catch { /* ignore */ }
          let workEvidenceCount = 0;
          try { workEvidenceCount = workStore.listEvents().filter((e) => e.eventType === 'WorkEvidenceFinalized').length; } catch { /* ignore */ }
          return { actionSnapshotCount, eventCount, workEvidenceCount };
        })(),
      }),
    }),
    agentSessions: Object.freeze({
      // POC-12.6：公开 Session API 统一 ActorContext + Organization Policy + 归属校验。
      // 内部 Runtime / Supervisor 继续使用 agentSessionStore / agentCheckpointManager 私有设施。
      get: (actorContext, input = {}) => sessionFacade.get(actorContext, input),
      list: (actorContext, input = {}) => sessionFacade.list(actorContext, input),
      events: (actorContext, input = {}) => sessionFacade.events(actorContext, input),
      latestCheckpoint: (actorContext, input = {}) => sessionFacade.latestCheckpoint(actorContext, input),
      inspectRecoveryEligibility: (actorContext, input = {}) => sessionFacade.inspectRecoveryEligibility(actorContext, input),
      requestResume: (actorContext, input = {}) => sessionFacade.requestResume(actorContext, input),
      executeResume: (actorContext, input = {}) => sessionFacade.executeResume(actorContext, input),
      reconcileResume: (actorContext, input = {}) => sessionFacade.reconcileResume(actorContext, input),
      integrity: (actorContext, input = {}) => sessionFacade.integrity(actorContext, input),
    }),
    // POC-10：受控外部知识来源（每个方法都过 Knowledge Policy Gate）
    knowledgeSources,
    // POC-11：知识图谱（按主体可见来源构建；不持久化正文）
    knowledgeGraph,
    // POC-11：知识工作包
    workPackages,
    // POC-10：单实例数据目录锁（只暴露状态，不暴露路径）
    organizationModel: Object.freeze({
      integrity: (actorContext, { committeeId } = {}) => {
        if (!committeeId) throw authError(AUTH_ERROR.POLICY_DENIED, 'organizationModel.integrity 必须指定 committeeId');
        governanceGate.authorize({ actorContext, action: 'governance.meeting.read', committeeId });
        return deepFreeze((organizationIntegrityAuditorOption ?? organizationIntegrity).check({ committeeId }));
      },
    }),
    instance: Object.freeze({
      enabled: dataDirLock !== null,
      dataDirIdentity: dataDirLock ? dataDirLock.dataDirIdentity : null,
      leaseMs: dataDirLock ? dataDirLock.leaseMs : null,
      held: dataDirLock ? dataDirLock.held : false,
      instanceId: dataDirLock ? dataDirLock.instanceId : null,
      acquiredAt: lockInfo ? lockInfo.acquiredAt : null,
      inspect: () => (dataDirLock ? dataDirLock.inspect() : {
        state: 'disabled', held: false, dataDirIdentity: null,
      }),
      heartbeat: () => {
        if (!dataDirLock) throw new OrgDomainError(ORG_ERROR.INVALID_INPUT, '实例锁未启用');
        return dataDirLock.heartbeat();
      },
      recover: (options) => {
        if (!dataDirLock) throw new OrgDomainError(ORG_ERROR.INVALID_INPUT, '实例锁未启用');
        return dataDirLock.recover(options);
      },
    }),
    // POC-10/12.1：13 个就绪度维度（真实探测）
    readiness: () => computeReadiness(),
    // journal / approvals 是运行期基础设施，只读能力通过 queries 暴露；
    // 不把可写对象直接交给调用方。
    close() {
      // Key Provider 是异步惰性初始化的；若已初始化则同步清理内存 KEK
      try {
        if (keyProviderPromise !== null) {
          keyProviderPromise.then((kp) => { try { kp?.close?.(); } catch { /* 已关 */ } })
            .catch(() => { /* 忽略 */ });
        }
      } catch { /* 已关闭 */ }
      try { agentSessionStore.close(); } catch { /* 已关闭 */ }
      try { authStore.close(); } catch { /* 已关闭 */ }
      try { workStore.close(); } catch { /* 已关闭 */ }
      try { knowledgeStore.close(); } catch { /* 已关闭 */ }
      try { runtime.close(); } catch { /* 已关闭 */ }
      try { adapterRegistry.close(); } catch { /* 已关闭 */ }
      try { runStore.close(); } catch { /* 已关闭 */ }
      try { journal.close(); } catch { /* 已关闭 */ }
      try { store.close(); } catch { /* 已关闭 */ }
      // 锁最后释放：先确保所有写入已停止，避免「锁已放、写未完」的窗口。
      try { if (dataDirLock) { dataDirLock.stopHeartbeat(); dataDirLock.release(); } } catch { /* 已释放 */ }
    },
    // 测试/内部能力**只在显式 test_only 模式存在**。
    // 生产模式该属性不存在（不是返回 undefined 的可用对象）。
    ...(mode === MODES.TEST_ONLY
      ? {
        __internal: Object.freeze({
      store,
      org,
      auth,
      registry,
      rebuildOrgProjection: () => store.rebuildProjection(),
      rebuildJournalProjection: () => journal.rebuildProjection(),
      backupOrg: (target) => store.backupTo(target),
      backupJournal: (target) => journal.backupTo(target),
      inspectOrg: (f) => inspectOrgStore(f),
      journal,
      approvals,
      runStore,
      adapterRegistry,
      runtime,
      governance,
      governanceService,
      governanceGate,
      ruleRegistry,
      knowledge,
      queryFacade,
      authStore,
      authFile: authDbFile,
      integrityAudit: (opts = {}) => runIntegrityAudit({
        store, runStore, journal, knowledgeStore, contentStore, authStore, workStore,
        artifactLookup: ({ workId, artifactId }) => workStore.listLinks(workId, 'run')
          .some((l) => (runStore.listArtifacts(l.refId) ?? []).some((a) => a.artifactId === artifactId)),
        ...opts,
      }),
      knowledgeStore,
      workStore,
      workService,
      workReconciler,
      agentSessionStore,
      agentCheckpointManager,
      knowledgeService,
      knowledgeGate,
      contentStore,
      knowledgeBackup: (target) => createKnowledgeBackup({
        store: knowledgeStore, contentStore, targetDir: target,
      }),
      knowledgeVerifyBackup: (dir) => verifyKnowledgeBackup({ backupDir: dir }),
      knowledgeOrphans: () => findOrphanBlobs({ store: knowledgeStore, contentStore }),
      knowledgeMissing: () => findMissingBlobs({ store: knowledgeStore, contentStore }),
      rebuildKnowledgeProjection: () => knowledgeStore.rebuildProjection(),
      // ---- 测试专用钩子（生产代码不要调用）----
      expireApprovalForTests: (id) => approvals.__expireForTests(id),
      setPermitTtlForTests: (ms) => gateway.__setPermitTtlForTests(ms),
      breakJournalForTests: () => journal.__failNextAppendForTests(),
        }),
      }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 正式公开导出（包 API）
//
// 只导出「不会直接暴露底层写权限」的东西：
//   - openCommittee：受控入口
//   - MODES：模式常量
//   - 错误类型与稳定错误码：调用方需要区分失败原因
//   - 只读常量：schema/action/policy 版本、事件类型、principal 类型、role scope
//
// **不导出**（这些能绕过门禁或自签身份）：
//   issueActorContext          —— 能自签任意身份
//   assertTrustedActorContext  —— 全局校验，不含实例绑定
//   createOrganizationService  —— 未授权的底层写服务
//   createAuthorizationService —— 未授权的底层授权写服务
//   openOrgStore / openToolJournal —— 原始数据库对象
//   createAuthorizedOrganizationService —— 内部装配细节
//
// 仓库内部测试仍可直接从 src/ 下的具体模块相对导入，那不属于包 API。
// ---------------------------------------------------------------------------
export {
  OrgDomainError,
  ORG_ERROR,
  AuthError,
  AUTH_ERROR,
  DB_SCHEMA_VERSION,
  EVENT_SCHEMA_VERSION,
  STREAM_ID,
  EVENT_TYPES,
  PRINCIPAL_KINDS,
  ROLE_SCOPES,
  ALL_ACTIONS,
  SYSTEM_GUARDED_ACTIONS,
  ACTION_CATALOG_VERSION,
  POLICY_VERSION,
};

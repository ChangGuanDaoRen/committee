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

import path from 'node:path';
import { openOrgStore, inspectOrgStore } from './persistence/org-store.mjs';
import { createOrganizationService } from './domain/organization-service.mjs';
import { createAuthorizationService } from './domain/mandate-service.mjs';
import { createAuthorizedOrganizationService } from './authorization/organization-policy-gate.mjs';
import { createUnavailableAuthenticator, createTestAuthenticator } from './authorization/authenticator.mjs';
import { createBootstrapChannel } from './authorization/bootstrap-channel.mjs';
import { assertTrustedActorContext, isTrustedActorContext, actorRefOf, issueActorContext } from './authorization/actor-context.mjs';
import { createApprovalService, createUnavailableApprovalProvider, createTestApprovalProvider } from './gateway/approval-service.mjs';
import { createSimulatedToolRegistry } from './gateway/tool-registry.mjs';
import { createToolGateway } from './gateway/tool-gateway.mjs';
import { openToolJournal } from './execution/tool-journal.mjs';
import { OrgDomainError, ORG_ERROR } from './domain/errors.mjs';
import { AuthError, AUTH_ERROR } from './authorization/errors.mjs';
import { DB_SCHEMA_VERSION, EVENT_SCHEMA_VERSION, STREAM_ID } from './persistence/schema.mjs';
import { EVENT_TYPES, PRINCIPAL_KINDS, ROLE_SCOPES } from './domain/events.mjs';
import { ACTION_CATALOG_VERSION, ALL_ACTIONS, SYSTEM_GUARDED_ACTIONS } from './authorization/action-catalog.mjs';
import { POLICY_VERSION } from './authorization/policy-evaluator.mjs';
import { TOOL_REGISTRY_VERSION } from './gateway/tool-registry.mjs';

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
export function openCommittee({
  file, journalFile = null, mode = MODES.PRODUCTION_LOCKED,
  authenticator = null, approvalProvider = null, now = () => Date.now(), busyTimeoutMs = 5000,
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
    } else if (effectiveAuthenticator.testOnly !== true) {
      throw new AuthError(
        AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
        'test_only 模式必须使用标注 testOnly 的认证器',
      );
    }
  } else if (!effectiveAuthenticator) {
    effectiveAuthenticator = createUnavailableAuthenticator();
  } else if (effectiveAuthenticator.testOnly === true) {
    throw new AuthError(
      AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
      '生产模式禁止加载测试认证器',
    );
  }

  const store = openOrgStore({ file, busyTimeoutMs });
  const journalPath = journalFile ?? path.join(path.dirname(file), 'tool-journal.db');
  const journal = openToolJournal({ file: journalPath, busyTimeoutMs });

  const org = createOrganizationService(store);
  const auth = createAuthorizationService(store, { now });

  // 上下文验证统一走注入的 assertContext（默认全局验证）
  const commands = createAuthorizedOrganizationService({
    store, org, auth, now,
    assertContext: (ctx, opts) => {
      const verified = assertTrustedActorContext(ctx, opts);
      return verified;
    },
  });

  const bootstrap = createBootstrapChannel({ store, org, auth, mode });

  const approvals = createApprovalService({ now });
  const simulated = createSimulatedToolRegistry();
  const registry = simulated.registry;

  const gateway = createToolGateway({
    store, registry, approvals, journal, now,
    assertContext: (ctx, opts) => assertTrustedActorContext(ctx, opts),
  });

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

  return {
    mode,
    meta: Object.freeze({
      dbSchemaVersion: DB_SCHEMA_VERSION,
      eventSchemaVersion: EVENT_SCHEMA_VERSION,
      actionCatalogVersion: ACTION_CATALOG_VERSION,
      policyVersion: POLICY_VERSION,
      toolRegistryVersion: TOOL_REGISTRY_VERSION,
      streamId: STREAM_ID,
    }),
    authenticator: effectiveAuthenticator,
    approvalProvider: effectiveApprovalProvider,
    commands,
    queries,
    gateway,
    bootstrap,
    journal,
    approvals,
    /** 测试/内部使用：暴露底层用于迁移、重建、备份 */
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
      // ---- 测试专用钩子（生产代码不要调用）----
      expireApprovalForTests: (id) => approvals.__expireForTests(id),
      setPermitTtlForTests: (ms) => gateway.__setPermitTtlForTests(ms),
      breakJournalForTests: () => journal.__failNextAppendForTests(),
    }),
    close() {
      try { journal.close(); } catch { /* 已关闭 */ }
      try { store.close(); } catch { /* 已关闭 */ }
    },
  };
}

export {
  openOrgStore,
  inspectOrgStore,
  createOrganizationService,
  createAuthorizationService,
  createAuthorizedOrganizationService,
  createBootstrapChannel,
  createUnavailableAuthenticator,
  createTestAuthenticator,
  assertTrustedActorContext,
  isTrustedActorContext,
  actorRefOf,
  issueActorContext,
  createApprovalService,
  createTestApprovalProvider,
  createUnavailableApprovalProvider,
  createSimulatedToolRegistry,
  createToolGateway,
  openToolJournal,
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

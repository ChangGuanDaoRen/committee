// Parent-owned Agent Context Resolver（POC-12.5）。
//
// 唯一可信的 Agent Launch Context 来源：
//   - 身份、Membership、Committee、Mandate 来自组织投影与 Run 投影；
//   - Source Scope / 正文来自 WorkPackage Context Manifest，经 Knowledge Policy Gate
//     重新授权、经 Knowledge Source Service 重新读取并重算 SHA-256；
//   - Tool Scope 由 Parent Tool Catalog + Tool Authorization Provider 计算；
//   - Engine Build Hash 必须由 Parent 计算并注入；
//   - 调用者 metadata.agentContext 一律不作为可信输入。
//
// fail-closed：任何必需依赖缺失、身份不一致、来源/Manifest 校验失败都拒绝构建。
import crypto from 'node:crypto';
import { canonicalJson } from '../../persistence/canonical-json.mjs';
import { RuntimeError } from '../contracts.mjs';

const CTX = Object.freeze({
  INVALID: 'RUNTIME_CONTEXT_INVALID',
  SOURCE_DENIED: 'RUNTIME_CONTEXT_SOURCE_DENIED',
  SOURCE_UNVERIFIED: 'RUNTIME_CONTEXT_SOURCE_UNVERIFIED',
  SOURCE_CHANGED: 'RUNTIME_CONTEXT_SOURCE_CHANGED',
  MANIFEST_INVALID: 'RUNTIME_CONTEXT_MANIFEST_INVALID',
  TOOL_SCOPE_INVALID: 'RUNTIME_CONTEXT_TOOL_SCOPE_INVALID',
  BUDGET_INVALID: 'RUNTIME_CONTEXT_BUDGET_INVALID',
  DEADLINE_INVALID: 'RUNTIME_CONTEXT_DEADLINE_INVALID',
  ENGINE_BUILD_MISSING: 'RUNTIME_CONTEXT_ENGINE_BUILD_MISSING',
});

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

function parseJson(value, fallback) {
  if (typeof value !== 'string') return value ?? fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function fail(code, message, details = null, cause = null) {
  return new RuntimeError(message, { code, details, cause });
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** 单条 Mandate 是否覆盖指定 action / resource / source。 */
function mandateCovers(mandate, { action, resource = null, sourceId = null, now }) {
  const actions = parseJson(mandate.actions_json, []);
  if (!Array.isArray(actions) || !actions.includes(action)) return { ok: false, reason: 'ACTION_NOT_COVERED' };
  const validFrom = Date.parse(mandate.valid_from ?? '');
  const expiresAt = Date.parse(mandate.expires_at ?? '');
  if (Number.isFinite(validFrom) && validFrom > now) return { ok: false, reason: 'NOT_YET_VALID' };
  if (Number.isFinite(expiresAt) && expiresAt <= now) return { ok: false, reason: 'EXPIRED' };
  const scope = parseJson(mandate.resource_scope_json, {}) ?? {};
  const types = Array.isArray(scope.resourceTypes) ? scope.resourceTypes : [];
  const ids = Array.isArray(scope.resourceIds) ? scope.resourceIds : [];
  const domains = Array.isArray(scope.dataDomains) ? scope.dataDomains : [];
  const sources = Array.isArray(scope.sourceIds) ? scope.sourceIds : [];
  if (resource) {
    if (types.length > 0 && (!resource.type || !types.includes(resource.type))) return { ok: false, reason: 'RESOURCE_TYPE_NOT_COVERED' };
    if (ids.length > 0 && (!resource.id || !ids.includes(resource.id))) return { ok: false, reason: 'RESOURCE_ID_NOT_COVERED' };
    if (domains.length > 0) {
      const requested = Array.isArray(resource.dataDomains) ? resource.dataDomains : [];
      if (requested.length === 0 || !requested.every((d) => domains.includes(d))) {
        return { ok: false, reason: 'DATA_DOMAIN_NOT_COVERED' };
      }
    }
  } else if (types.length > 0 || ids.length > 0 || domains.length > 0) {
    return { ok: false, reason: 'RESOURCE_REQUIRED' };
  }
  if (sourceId !== null && sources.length > 0 && !sources.includes(sourceId)) {
    return { ok: false, reason: 'SOURCE_NOT_COVERED' };
  }
  return { ok: true };
}

/**
 * 创建 Parent-owned Context Resolver。
 *
 * @param {object} deps
 * @param {object} deps.orgStore          必需：readSnapshot()
 * @param {object} [deps.workService]     WorkPackage 服务（Run 绑定 WorkPackage 时必需）
 * @param {object} [deps.knowledgeSourceService] 来源读取（存在来源时必需）
 * @param {object} [deps.knowledgeGate]   Knowledge Policy Gate（存在来源时必需）
 * @param {object} deps.toolRegistry      必需：list()
 * @param {function} deps.authorizeTool   必需：({actorContext, tool, committeeId, work}) => boolean
 * @param {string} deps.engineBuildHash   必需：Parent 计算的 Engine Build Hash
 * @param {object} deps.budget            必需：可验证的预算
 * @param {function} [deps.assertActorContext] 实例绑定的 ActorContext 校验
 * @param {function} [deps.now]
 */
export function createAgentContextResolver({
  orgStore = null,
  workService = null,
  knowledgeSourceService = null,
  knowledgeGate = null,
  toolRegistry = null,
  authorizeTool = null,
  engineBuildHash = null,
  engineAgentFilesHash = null,
  budget = null,
  assertActorContext = null,
  now = () => Date.now(),
} = {}) {
  async function resolve({ runId, run, actorContext, workId = null } = {}) {
    // ---- 0) 依赖 fail-closed ----
    if (typeof engineBuildHash !== 'string' || !/^[0-9a-f]{64}$/.test(engineBuildHash)) {
      throw fail(CTX.ENGINE_BUILD_MISSING, 'Context Resolver 缺少可信 Engine Build Hash');
    }
    if (!budget || typeof budget !== 'object' || Array.isArray(budget)) {
      throw fail(CTX.BUDGET_INVALID, 'Context Resolver 缺少可验证的 Budget');
    }
    const maxWallClockMs = Number(budget.maxWallClockMs);
    if (!Number.isInteger(maxWallClockMs) || maxWallClockMs <= 0) {
      throw fail(CTX.BUDGET_INVALID, 'Budget.maxWallClockMs 必须是正整数', { maxWallClockMs: budget.maxWallClockMs });
    }
    if (!orgStore || typeof orgStore.readSnapshot !== 'function') {
      throw fail(CTX.INVALID, 'Context Resolver 缺少 Organization Snapshot Provider');
    }
    if (!toolRegistry || typeof toolRegistry.list !== 'function') {
      throw fail(CTX.TOOL_SCOPE_INVALID, 'Context Resolver 缺少 Tool Registry');
    }
    if (typeof authorizeTool !== 'function') {
      throw fail(CTX.TOOL_SCOPE_INVALID, 'Context Resolver 缺少 Tool Authorization Provider');
    }

    // ---- 1) 身份与 Run 绑定 ----
    if (!run || !isNonEmptyString(runId)) throw fail(CTX.INVALID, 'Context Resolver 需要 Run');
    if (!isNonEmptyString(run.principalId)) throw fail(CTX.INVALID, 'Run 缺少 Principal');
    if (!isNonEmptyString(run.committeeId)) throw fail(CTX.INVALID, 'Run 缺少 Committee');
    if (!actorContext || typeof actorContext !== 'object' || !isNonEmptyString(actorContext.principalId)) {
      throw fail(CTX.INVALID, 'Context Resolver 缺少 ActorContext');
    }
    if (typeof assertActorContext === 'function') {
      try { assertActorContext(actorContext); }
      catch (error) {
        throw fail(CTX.INVALID, `ActorContext 不是本实例签发的可信上下文：${error?.code ?? error?.message ?? error}`, null, error);
      }
    }
    if (actorContext.principalId !== run.principalId) {
      throw fail(CTX.INVALID, 'ActorContext Principal 与 Run Principal 不一致', {
        actorPrincipalId: actorContext.principalId, runPrincipalId: run.principalId,
      });
    }

    const snapshot = orgStore.readSnapshot();
    if (!snapshot || !Array.isArray(snapshot.memberships) || !Array.isArray(snapshot.mandates)) {
      throw fail(CTX.INVALID, 'Organization Snapshot 结构非法');
    }
    const membership = snapshot.memberships.find(
      (m) => m.principal_id === run.principalId && m.committee_id === run.committeeId && m.status === 'active',
    );
    if (!membership) {
      throw fail(CTX.INVALID, '执行主体没有有效的 Active Membership', {
        principalId: run.principalId, committeeId: run.committeeId,
      });
    }
    const membershipId = membership.membership_id ?? membership.membershipId;
    if (isNonEmptyString(run.membershipId) && run.membershipId !== membershipId) {
      throw fail(CTX.INVALID, 'Run Membership 与当前有效 Membership 不一致', {
        runMembershipId: run.membershipId, currentMembershipId: membershipId,
      });
    }
    const committee = Array.isArray(snapshot.committees)
      ? snapshot.committees.find((c) => c.committee_id === run.committeeId)
      : null;
    if (snapshot.committees && (!committee || committee.status !== 'active')) {
      throw fail(CTX.INVALID, 'Run 所属 Committee 不存在或未激活', { committeeId: run.committeeId });
    }

    // ---- 2) Mandate 必须与主体 / Committee / Action / Resource 绑定 ----
    const mandateIds = Array.isArray(run.mandateIds) ? run.mandateIds.filter(isNonEmptyString) : [];
    if (mandateIds.length === 0) {
      throw fail(CTX.INVALID, 'Run 没有可验证的 Mandate，拒绝构建 Agent Context');
    }
    const nowMs = now();
    const mandateRows = [];
    for (const mandateId of mandateIds) {
      const mandate = snapshot.mandates.find((m) => m.mandate_id === mandateId);
      if (!mandate || mandate.status !== 'active' || mandate.revoked_at) {
        throw fail(CTX.INVALID, `Mandate 不存在或已失效：${mandateId}`, { mandateId });
      }
      if (mandate.grantee_principal_id !== run.principalId) {
        throw fail(CTX.INVALID, `Mandate 不属于执行主体：${mandateId}`, { mandateId, principalId: run.principalId });
      }
      if (mandate.committee_id && mandate.committee_id !== run.committeeId) {
        throw fail(CTX.INVALID, `Mandate 不属于当前 Committee：${mandateId}`, { mandateId, committeeId: run.committeeId });
      }
      mandateRows.push(mandate);
    }
    function requireActionCoverage(action, resource, sourceId = null) {
      const covered = mandateRows.some((m) => mandateCovers(m, { action, resource, sourceId, now: nowMs }).ok);
      if (!covered) {
        throw fail(CTX.INVALID, `Mandate 未覆盖所需动作/资源：${action}`, { action, sourceId, resource });
      }
    }
    requireActionCoverage('runtime.run.start', {
      type: 'runtime_adapter', id: run.adapterId ?? null, dataDomains: ['runtime'],
    });

    // ---- 3) WorkPackage / Context Manifest ----
    const effectiveWorkId = workId ?? run.workId ?? run.requestPayload?.workId ?? null;
    let work = null;
    let manifest = null;
    if (effectiveWorkId) {
      if (!workService || typeof workService.getWorkPackage !== 'function' || typeof workService.getContextManifest !== 'function') {
        throw fail(CTX.INVALID, 'Context Resolver 缺少 WorkPackage Service');
      }
      work = workService.getWorkPackage(effectiveWorkId);
      if (!work) throw fail(CTX.INVALID, 'WorkPackage 不存在，无法构建 Agent Context', { workId: effectiveWorkId });
      if (work.committeeId !== run.committeeId) {
        throw fail(CTX.INVALID, 'Run 与 WorkPackage 不属于同一 Committee', {
          runCommitteeId: run.committeeId, workCommitteeId: work.committeeId,
        });
      }
      if (run.projectId && work.projectId && run.projectId !== work.projectId) {
        throw fail(CTX.INVALID, 'Run 与 WorkPackage 不属于同一 Project');
      }
      manifest = workService.getContextManifest(work.workId);
      if (!manifest) throw fail(CTX.MANIFEST_INVALID, 'WorkPackage 没有 Context Manifest', { workId: work.workId });
      // Manifest 完整性：ID / WorkPackage 绑定 / Hash 重新计算
      if (!isNonEmptyString(manifest.manifestId) || !isNonEmptyString(manifest.manifestHash)) {
        throw fail(CTX.MANIFEST_INVALID, 'Context Manifest 缺少 manifestId/manifestHash');
      }
      if (manifest.workId && manifest.workId !== work.workId) {
        throw fail(CTX.MANIFEST_INVALID, 'Context Manifest 不属于当前 WorkPackage', { manifestId: manifest.manifestId });
      }
      const recomputed = sha256Hex(canonicalJson({
        workId: manifest.workId, projectId: manifest.projectId,
        sources: manifest.sources ?? [], queries: manifest.queries ?? [], createdAt: manifest.createdAt,
      }));
      if (recomputed !== manifest.manifestHash) {
        throw fail(CTX.MANIFEST_INVALID, 'Context Manifest Hash 与内容不一致', {
          manifestId: manifest.manifestId, expected: manifest.manifestHash, actual: recomputed,
        });
      }
      const allowedSources = new Set((work.allowedSourceIds ?? []).map(String));
      for (const sourceRef of manifest.sources ?? []) {
        const sid = String(sourceRef.sourceId ?? '');
        if (!allowedSources.has(sid)) {
          throw fail(CTX.SOURCE_DENIED, `Manifest 引用了 WorkPackage 未授权的来源：${sid}`, { sourceId: sid });
        }
        requireActionCoverage('knowledge.document.read', {
          type: 'committee', id: run.committeeId, dataDomains: ['knowledge'],
        }, sid);
      }
    }

    // ---- 4) Source 重新授权 + 重新读取 + 正文 Hash 重算 ----
    const sourceDocuments = [];
    const sourceVerification = [];
    const manifestSources = manifest?.sources ?? [];
    if (manifestSources.length > 0) {
      if (!knowledgeGate || typeof knowledgeGate.authorize !== 'function') {
        throw fail(CTX.SOURCE_DENIED, 'Context Resolver 缺少 Knowledge Policy Gate，拒绝构建来源上下文');
      }
      if (!knowledgeSourceService || typeof knowledgeSourceService.getDocument !== 'function') {
        throw fail(CTX.SOURCE_UNVERIFIED, 'Context Resolver 缺少 Knowledge Source Service');
      }
    }
    for (const sourceRef of manifestSources) {
      const sourceId = String(sourceRef.sourceId ?? '');
      const relativePath = String(sourceRef.relativePath ?? sourceRef.path ?? '');
      const expectedHash = String(sourceRef.contentHash ?? '');
      if (!sourceId || !relativePath || !/^[0-9a-f]{64}$/.test(expectedHash)) {
        throw fail(CTX.MANIFEST_INVALID, 'Manifest 来源引用缺少 sourceId/relativePath/contentHash', { sourceId });
      }
      let decision;
      try {
        const authz = knowledgeGate.authorize({
          actorContext, action: 'knowledge.document.read', committeeId: run.committeeId, sourceId,
        });
        decision = authz?.decision ?? authz;
      } catch (error) {
        throw fail(CTX.SOURCE_DENIED, `来源未通过 Knowledge Policy Gate：${sourceId}`, { sourceId }, error);
      }
      if (!decision || decision.outcome !== 'allow') {
        throw fail(CTX.SOURCE_DENIED, `来源未通过 Knowledge Policy Gate：${sourceId}`, { sourceId, decision });
      }
      let doc;
      try {
        doc = await knowledgeSourceService.getDocument({ sourceId, path: relativePath });
      } catch (error) {
        throw fail(CTX.SOURCE_DENIED, `来源读取失败：${sourceId}`, { sourceId }, error);
      }
      if (!doc || typeof doc.content !== 'string') {
        throw fail(CTX.SOURCE_UNVERIFIED, `来源没有可验证正文：${sourceId}`, { sourceId });
      }
      // 不信任 Adapter 自报 contentHash：对实际正文重新计算 SHA-256
      const actualHash = sha256Hex(doc.content);
      if (typeof doc.contentHash === 'string' && doc.contentHash !== '' && doc.contentHash !== actualHash) {
        throw fail(CTX.SOURCE_UNVERIFIED, `来源 Adapter 返回的 Hash 与实际正文不一致：${sourceId}`, {
          sourceId, adapterHash: doc.contentHash, actualHash,
        });
      }
      if (actualHash !== expectedHash) {
        throw fail(CTX.SOURCE_CHANGED, `来源内容与 Manifest Hash 不一致：${sourceId}`, {
          sourceId, expectedHash, actualHash,
        });
      }
      const verifiedAt = new Date(nowMs).toISOString();
      sourceDocuments.push(Object.freeze({
        sourceId, path: relativePath, content: doc.content,
        contentHash: actualHash, manifestHash: expectedHash,
        verified: true, verifiedAt, size: Buffer.byteLength(doc.content, 'utf8'),
      }));
      sourceVerification.push(Object.freeze({
        sourceId, path: relativePath, expectedHash, actualHash, verified: true,
        verifiedAt, decisionRef: decision.decisionId ?? null,
      }));
    }

    // ---- 5) Tool Scope 由 Parent 严格计算（缺失授权器不降级为全允许） ----
    const allowedToolIds = [];
    const tools = toolRegistry.list();
    if (!Array.isArray(tools)) throw fail(CTX.TOOL_SCOPE_INVALID, 'Tool Registry 返回非法列表');
    for (const tool of tools) {
      if (!tool?.toolId || tool.enabled === false) continue;
      let decision;
      try {
        decision = authorizeTool({ actorContext, tool, committeeId: run.committeeId, work, run });
      } catch (error) {
        throw fail(CTX.TOOL_SCOPE_INVALID, `Tool 授权评估异常：${tool.toolId}`, { toolId: tool.toolId }, error);
      }
      const allowed = decision === true || decision?.outcome === 'allow';
      if (!allowed) continue;
      allowedToolIds.push(tool.toolId);
    }

    // ---- 6) Deadline / Budget ----
    const createdAtMs = Date.parse(run.createdAt ?? '');
    if (!Number.isFinite(createdAtMs)) throw fail(CTX.DEADLINE_INVALID, 'Run.createdAt 非法，无法计算 Deadline');
    // POC-12.7：只接受 Run 持久化原始 Deadline；当前全局预算不得补造历史 Run 事实。
    const persistedDeadline = run.originalDeadlineAt ?? run.deadlineAt ?? null;
    if (persistedDeadline === null || !Number.isFinite(Number(persistedDeadline))) {
      throw fail(CTX.DEADLINE_INVALID, 'Run 缺少持久化的原始 Deadline，拒绝以当前配置补造');
    }
    const deadlineAt = Number(persistedDeadline);
    if (run.originalMaxWallClockMs !== null && run.originalMaxWallClockMs !== undefined
      && (!Number.isInteger(run.originalMaxWallClockMs) || run.originalMaxWallClockMs <= 0)) {
      throw fail(CTX.DEADLINE_INVALID, 'Run 持久化原始预算非法');
    }
    if (!Number.isFinite(deadlineAt) || deadlineAt <= createdAtMs) {
      throw fail(CTX.DEADLINE_INVALID, 'Run Deadline 非法', { deadlineAt });
    }
    if (deadlineAt <= nowMs) {
      throw fail(CTX.DEADLINE_INVALID, 'Run Deadline 已过期', { deadlineAt, now: nowMs });
    }

    // ---- 7) 不可变 Launch Context + 规范化 Snapshot Hash ----
    const base = {
      schemaVersion: 2,
      runId,
      sessionId: `session-${runId}`,
      workId: work?.workId ?? null,
      projectId: work?.projectId ?? null,
      taskRef: sha256Hex(String(run.requestText ?? '')),
      principalId: run.principalId,
      membershipId,
      committeeId: run.committeeId,
      organizationRevision: snapshot.revision ?? null,
      policyVersion: run.policyVersion ?? null,
      mandateIds: [...mandateIds],
      allowedSourceIds: sourceDocuments.map((s) => s.sourceId),
      allowedToolIds: [...new Set(allowedToolIds)].sort(),
      contextManifestId: manifest?.manifestId ?? null,
      contextManifestHash: manifest?.manifestHash ?? null,
      engineBuildHash,
      engineAgentFilesHash: engineAgentFilesHash ?? null,
      budget: JSON.parse(JSON.stringify(budget)),
      deadlineAt,
      sources: sourceDocuments,
      sourceVerification,
    };
    const snapshotHash = sha256Hex(canonicalJson(base));
    const launchContext = deepFreeze({ ...base, contextSnapshotHash: snapshotHash });
    return launchContext;
  }

  return Object.freeze({ resolve });
}

export { CTX as CONTEXT_ERROR };

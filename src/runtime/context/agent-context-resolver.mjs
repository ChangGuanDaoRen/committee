// Parent-owned Agent Context Resolver（POC-12.4）。
//
// 唯一可信的 Agent Launch Context 来源。调用者传入的 metadata.agentContext
// 不再被当作可信上下文；所有身份、授权、来源、工具和 Engine Build Hash
// 都由 Parent 从组织事实、WorkPackage/Manifest 与 Knowledge Source Service 生成。
import crypto from 'node:crypto';
import { RuntimeError } from '../contracts.mjs';

function sha256(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }

export function createAgentContextResolver({
  orgStore = null,
  workService = null,
  knowledgeSourceService = null,
  knowledgeGate = null,
  toolRegistry = null,
  authorizeTool = null,
  engineBuildHash = null,
  budget = null,
  now = () => Date.now(),
} = {}) {
  async function resolve({ runId, run, actorContext, workId = null } = {}) {
    if (!run || !runId) throw new RuntimeError('Context Resolver 需要 Run', { code: 'RUNTIME_CONTEXT_INVALID' });
    if (!actorContext?.principalId) throw new RuntimeError('Context Resolver 缺少 ActorContext', { code: 'RUNTIME_CONTEXT_INVALID' });
    if (!run.committeeId) throw new RuntimeError('Run 缺少 Committee', { code: 'RUNTIME_CONTEXT_INVALID' });
    const effectiveWorkId = workId ?? null;
    const work = effectiveWorkId ? workService.getWorkPackage(effectiveWorkId) : null;
    if (effectiveWorkId && !work) throw new RuntimeError('WorkPackage 不存在，无法构建 Agent Context', { code: 'RUNTIME_CONTEXT_INVALID' });
    if (work && work.committeeId !== run.committeeId) {
      throw new RuntimeError('Run 与 WorkPackage 不属于同一 Committee', { code: 'RUNTIME_CONTEXT_INVALID' });
    }
    const snapshot = orgStore?.readSnapshot ? orgStore.readSnapshot() : null;
    const membership = snapshot?.memberships?.find((m) => m.principal_id === run.principalId && m.committee_id === run.committeeId && m.status === 'active');
    if (!membership) throw new RuntimeError('执行主体没有有效的 Active Membership', { code: 'RUNTIME_CONTEXT_INVALID' });
    // Mandate 必须仍然有效：撤销/过期/不属于执行主体的 Mandate 不得用于派发。
    const mandateRows = Array.isArray(snapshot?.mandates) ? snapshot.mandates : [];
    for (const mandateId of (Array.isArray(run.mandateIds) ? run.mandateIds : [])) {
      const mandate = mandateRows.find((m) => m.mandate_id === mandateId);
      if (!mandate || mandate.status !== 'active' || mandate.revoked_at) {
        throw new RuntimeError(`Mandate 不存在或已失效：${mandateId}`, { code: 'RUNTIME_CONTEXT_INVALID', details: { mandateId } });
      }
      if (mandate.grantee_principal_id && mandate.grantee_principal_id !== run.principalId) {
        throw new RuntimeError(`Mandate 不属于执行主体：${mandateId}`, { code: 'RUNTIME_CONTEXT_INVALID', details: { mandateId } });
      }
    }

    const manifest = work ? workService.getContextManifest(work.workId) : null;
    if (work && !manifest) throw new RuntimeError('WorkPackage 没有 Context Manifest', { code: 'RUNTIME_CONTEXT_INVALID' });
    const sourceDocuments = [];
    for (const sourceRef of manifest?.sources ?? []) {
      const sourceId = String(sourceRef.sourceId ?? '');
      const path = String(sourceRef.relativePath ?? sourceRef.path ?? '');
      if (!sourceId || !path) throw new RuntimeError('Manifest 来源引用缺少 sourceId/path', { code: 'RUNTIME_CONTEXT_INVALID' });
      let decision = null;
      if (knowledgeGate?.authorize) {
        const authz = knowledgeGate.authorize({ actorContext, action: 'knowledge.document.read', committeeId: run.committeeId, sourceId });
        decision = authz?.decision ?? authz ?? { outcome: 'allow' };
        if (decision?.outcome !== 'allow') {
          throw new RuntimeError(`来源未通过 Knowledge Policy Gate：${sourceId}`, { code: 'RUNTIME_CONTEXT_SOURCE_DENIED', details: { sourceId, decision } });
        }
      }
      if (!knowledgeSourceService) throw new RuntimeError('Context Resolver 未配置 Knowledge Source Service', { code: 'RUNTIME_CONTEXT_INVALID' });
      let doc;
      try {
        doc = await knowledgeSourceService.getDocument({ sourceId, path });
      } catch (error) {
        throw new RuntimeError(`来源读取失败：${sourceId}`, {
          code: 'RUNTIME_CONTEXT_SOURCE_DENIED', details: { sourceId }, cause: error,
        });
      }
      const expectedHash = sourceRef.contentHash ?? null;
      const actualHash = doc?.contentHash ?? null;
      if (!actualHash) throw new RuntimeError(`来源无法计算 Hash：${sourceId}`, { code: 'RUNTIME_CONTEXT_SOURCE_UNVERIFIED' });
      if (expectedHash && actualHash !== expectedHash) {
        throw new RuntimeError(`来源内容与 Manifest Hash 不一致：${sourceId}`, {
          code: 'RUNTIME_CONTEXT_SOURCE_CHANGED', details: { sourceId, expectedHash, actualHash },
        });
      }
      sourceDocuments.push({
        sourceId, path, content: String(doc.content ?? ''),
        contentHash: actualHash, manifestHash: expectedHash,
        verified: Boolean(expectedHash && actualHash === expectedHash),
        size: Number(doc.bytes ?? 0),
      });
    }

    // Tool Scope 由 Parent 计算；Tool Registry 仅决定可见性，真正授权仍在 Tool Gateway。
    const allowedToolIds = [];
    const tools = toolRegistry?.list ? toolRegistry.list() : [];
    for (const tool of tools) {
      if (!tool?.toolId || tool.enabled === false) continue;
      if (typeof authorizeTool === 'function') {
        const decision = authorizeTool({ actorContext, tool, committeeId: run.committeeId, work });
        if (decision !== true) continue;
      }
      allowedToolIds.push(tool.toolId);
    }

    const launchContext = {
      schemaVersion: 1,
      runId,
      sessionId: `session-${runId}`,
      workId: work?.workId ?? null,
      principalId: run.principalId,
      membershipId: membership.membership_id ?? membership.membershipId,
      committeeId: run.committeeId,
      organizationRevision: snapshot?.revision ?? null,
      policyVersion: run.policyVersion ?? null,
      mandateIds: Array.isArray(run.mandateIds) ? run.mandateIds : [],
      allowedSourceIds: sourceDocuments.map((s) => s.sourceId),
      allowedToolIds: [...new Set(allowedToolIds)],
      contextManifestId: manifest?.manifestId ?? null,
      contextManifestHash: manifest?.manifestHash ?? null,
      engineBuildHash: engineBuildHash ?? null,
      budget: budget ?? {},
      deadlineAt: Date.parse(run.createdAt ?? '') + Number(budget?.maxWallClockMs ?? 120000),
      sources: sourceDocuments,
      sourceVerification: sourceDocuments.map((s) => ({ sourceId: s.sourceId, expectedHash: s.manifestHash, actualHash: s.contentHash, verified: s.verified })),
    };
    launchContext.contextSnapshotHash = sha256(JSON.stringify({
      ...launchContext,
      sources: sourceDocuments.map(({ content, ...rest }) => ({ ...rest, contentHash: rest.contentHash })),
    }));
    return Object.freeze(launchContext);
  }
  return Object.freeze({ resolve });
}

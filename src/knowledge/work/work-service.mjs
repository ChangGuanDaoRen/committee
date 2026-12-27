// Knowledge WorkPackage 服务（POC-11）。
//
// 业务任务与执行上下文，与 Runtime Run 是不同对象：
//   WorkPackage = 项目任务 + 知识上下文 + 成果/提案的追溯壳
//   Run         = 一次 Agent 执行的生命周期
//   Artifact    = 执行产物
//   Proposal    = 待审知识修改
//   Decision    = 正式治理事实
//
// 硬规则：
// 1. 状态机严格转移（表驱动，不允许跳转）。
// 2. 上下文清单（Context Manifest）写入后不可变；改上下文要新建清单。
// 3. 完成条件：所有关联 Run 必须终态、不得有 outcome_unknown；
//    至少有一个产出（artifact / report / proposal）。
// 4. 关联 Run 前必须有 manifest；不允许「先跑后补上下文」。

import crypto from 'node:crypto';
import { canonicalJson } from '../../persistence/canonical-json.mjs';
import {
  WORK_STATUS, WORK_TRANSITIONS, WORK_ERROR, workError, manifestHashOf,
} from './work-store.mjs';

function sha256Hex(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

function newWorkId() {
  return `wkp-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function newManifestId() {
  return `cmf-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown']);
const CRITERION_KINDS = new Set(['artifact_exists', 'artifact_hash_valid', 'source_hash_match', 'run_terminal', 'tool_invocation_evidence', 'manual_review']);

function normalizeCriteria(input = []) {
  if (!Array.isArray(input)) throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_INVALID, 'acceptanceCriteria 必须是数组');
  return input.map((c, index) => {
    if (!c || typeof c !== 'object') throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_INVALID, `第 ${index + 1} 条 Criteria 非法`);
    const criterionId = String(c.criterionId ?? `ac-${index + 1}`);
    const description = String(c.description ?? '').trim();
    const verificationKind = String(c.verificationKind ?? 'artifact_exists');
    if (!criterionId || !description) throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_INVALID, 'Criteria 需要 criterionId / description');
    if (!CRITERION_KINDS.has(verificationKind)) throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_INVALID, `未知 verificationKind：${verificationKind}`);
    return {
      criterionId, description, verificationKind,
      required: c.required !== false,
      requiredEvidence: Array.isArray(c.requiredEvidence) ? c.requiredEvidence.map(String) : [],
      status: 'pending', evidenceRefs: [], unmetReason: null,
    };
  });
}

/**
 * 创建 WorkPackage 服务。
 *
 * @param {object} deps
 * @param {object} deps.store openWorkStore(...)
 * @param {function} [deps.getRunStatus] (runId) => { status } | null（注入运行时查询）
 * @param {function} [deps.now]
 */
export function createWorkService({ store, getRunStatus = null, artifactVerifier = null, artifactSnapshot = null, toolInvocationLookup = null, modelRequestLookup = null, modelEvidenceCollector = null, sourceVerifier = null, authorizeReview = null, authorizeReviewCurrent = null, getMembership = null, now = () => Date.now() }) {
  function iso() { return new Date(now()).toISOString(); }

  function requireWork(workId) {
    const w = store.getWork(workId);
    if (!w) throw workError(WORK_ERROR.NOT_FOUND, `WorkPackage 不存在：${workId}`, { workId });
    return w;
  }

  function transition(work, to, { actorRef = 'system', outcomeNote = null, eventType = 'WorkPackageStatusChanged' } = {}) {
    const allowed = WORK_TRANSITIONS[work.status] ?? [];
    if (!allowed.includes(to)) {
      throw workError(
        WORK_ERROR.INVALID_TRANSITION,
        `不允许的状态转移：${work.status} → ${to}`,
        { workId: work.workId, from: work.status, to },
      );
    }
    const ok = store.updateWorkStatus(work.workId, work.status, to, { outcomeNote });
    if (!ok) {
      throw workError(WORK_ERROR.INVALID_TRANSITION, '状态转移失败（并发修改）', { workId: work.workId, to });
    }
    store.appendEvent({
      eventType, actorRef, occurredAt: iso(),
      payload: { workId: work.workId, from: work.status, to, outcomeNote },
    });
    return requireWork(work.workId);
  }

  /** 创建（draft）。 */
  function createWorkPackage({
    projectId, committeeId, title, objective, allowedSourceIds = [], createdBy, workId = null,
    acceptanceCriteria = [], resolutionId = null, agendaItemId = null, mandateId = null,
  }) {
    if (!projectId || !committeeId || !title) {
      throw workError(WORK_ERROR.INVALID_INPUT, 'projectId / committeeId / title 必填');
    }
    const id = workId ?? newWorkId();
    const criteria = normalizeCriteria(acceptanceCriteria);
    const work = store.insertWork({
      workId: id, projectId, committeeId, title, objective: objective ?? '',
      status: WORK_STATUS.DRAFT, createdBy: String(createdBy ?? 'unknown'),
      allowedSourceIds: [...allowedSourceIds], contextManifestId: null,
      acceptanceCriteria: criteria,
      resolutionId, agendaItemId, mandateId,
      createdAt: iso(), updatedAt: iso(),
    });
    store.appendEvent({
      eventType: 'WorkPackageCreated', actorRef: String(createdBy ?? 'unknown'),
      occurredAt: iso(), payload: { ...work, acceptanceCriteria: criteria },
    });
    return work;
  }

  function getWorkPackage(workId) { return requireWork(workId); }

  function setAcceptanceCriteria({ workId, criteria = [], actorRef = 'system' }) {
    const work = requireWork(workId);
    if (work.status !== WORK_STATUS.DRAFT) {
      throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_FROZEN, 'Acceptance Criteria 只能在 draft 阶段设置', { workId, status: work.status });
    }
    const normalized = normalizeCriteria(criteria);
    store.setAcceptanceCriteria(workId, normalized, null);
    store.appendEvent({ eventType: 'WorkAcceptanceCriteriaSet', actorRef, occurredAt: iso(), payload: { workId, criteria: normalized } });
    return { workId, criteria: normalized };
  }

  function getAcceptanceCriteria(workId) {
    return requireWork(workId).acceptanceCriteria ?? [];
  }

  function listWorkPackages({ committeeId = null, projectId = null, status = null } = {}) {
    return store.listWorks({ committeeId, projectId, status });
  }

  /**
   * 设置上下文清单（不可变）。
   *
   * 只在 draft / ready 状态允许；清单必须非空。
   */
  function setContextManifest({ workId, sources = [], queries = [], actorRef = 'system' }) {
    const work = requireWork(workId);
    if (![WORK_STATUS.DRAFT, WORK_STATUS.READY].includes(work.status)) {
      throw workError(
        WORK_ERROR.MANIFEST_FROZEN,
        `状态 ${work.status} 不允许改上下文（先回 draft/ready）`,
        { workId, status: work.status },
      );
    }
    if (!Array.isArray(sources) || sources.length === 0) {
      throw workError(WORK_ERROR.INVALID_INPUT, '上下文清单至少需要一条来源引用');
    }
    // 只保留引用元数据（sourceId/path/hash/title），绝不存正文
    const normalized = sources.map((s) => ({
      sourceId: String(s.sourceId ?? ''),
      relativePath: String(s.relativePath ?? s.path ?? ''),
      contentHash: String(s.contentHash ?? ''),
      title: String(s.title ?? ''),
    }));
    for (const s of normalized) {
      if (!s.sourceId || !s.relativePath || !s.contentHash) {
        throw workError(WORK_ERROR.INVALID_INPUT, '来源引用需要 sourceId / relativePath / contentHash');
      }
      if (!work.allowedSourceIds.includes(s.sourceId)) {
        throw workError(
          WORK_ERROR.INVALID_INPUT,
          `上下文引用了未授权来源：${s.sourceId}（允许：${work.allowedSourceIds.join(',') || '无'}）`,
          { workId, sourceId: s.sourceId },
        );
      }
    }
    const payload = {
      workId, projectId: work.projectId,
      sources: normalized, queries: [...(queries ?? [])], createdAt: iso(),
    };
    const manifestHash = manifestHashOf(payload);
    const manifestId = newManifestId();
    store.insertManifest({
      manifestId, workId, manifestHash, payload, createdAt: payload.createdAt,
    });
    store.appendEvent({
      eventType: 'WorkContextManifestSet', actorRef, occurredAt: iso(),
      payload: { manifestId, workId, manifestHash, ...payload },
    });
    store.setManifestId(workId, manifestId);
    return {
      manifestId, workId, manifestHash, sources: normalized, createdAt: payload.createdAt,
    };
  }

  function getContextManifest(workId) {
    const work = requireWork(workId);
    if (!work.contextManifestId) return null;
    const m = store.getManifest(work.contextManifestId);
    if (!m) return null;
    // 展平：调用方直接拿 sources/queries，同时保留 manifestHash 与 payload
    return {
      manifestId: m.manifestId,
      workId: m.workId,
      manifestHash: m.manifestHash,
      createdAt: m.createdAt,
      projectId: m.payload?.projectId ?? work.projectId,
      sources: m.payload?.sources ?? [],
      queries: m.payload?.queries ?? [],
    };
  }

  /** draft → ready（需要 manifest）。 */
  function prepare({ workId, actorRef = 'system' }) {
    const work = requireWork(workId);
    if (!work.contextManifestId) {
      throw workError(
        WORK_ERROR.MANIFEST_REQUIRED,
        '准备前必须先建立上下文清单（setContextManifest）',
        { workId },
      );
    }
    if ((work.acceptanceCriteria ?? []).length > 0) {
      const frozen = work.acceptanceCriteria.map((c) => ({ ...c, status: 'pending', evidenceRefs: [], unmetReason: null }));
      store.setAcceptanceCriteria(workId, frozen, iso());
      store.appendEvent({ eventType: 'WorkAcceptanceCriteriaFrozen', actorRef, occurredAt: iso(), payload: { workId, criteria: frozen } });
    }
    return transition(work, WORK_STATUS.READY, { actorRef });
  }

  /** 关联 Run（ready → running；只有终态 Run 允许离开 running 到 review）。 */
  function linkRun({ workId, runId, actorRef = 'system' }) {
    const work = requireWork(workId);
    if (typeof runId !== 'string' || runId === '') {
      throw workError(WORK_ERROR.INVALID_INPUT, 'runId 必填');
    }
    if ([WORK_STATUS.DRAFT, WORK_STATUS.CANCELLED, WORK_STATUS.FAILED, WORK_STATUS.COMPLETED].includes(work.status)) {
      throw workError(
        WORK_ERROR.INVALID_TRANSITION,
        `状态 ${work.status} 不允许关联 Run`,
        { workId, status: work.status },
      );
    }
    if (!work.contextManifestId) {
      throw workError(WORK_ERROR.MANIFEST_REQUIRED, '关联 Run 前必须有上下文清单', { workId });
    }
    const res = store.addLink({ workId, linkType: 'run', refId: runId });
    if (res.added) {
      store.appendEvent({
        eventType: 'WorkLinkAdded', actorRef, occurredAt: iso(),
        payload: { linkId: res.linkId, workId, linkType: 'run', refId: runId, meta: {} },
      });
    }
    let current = work;
    if (work.status === WORK_STATUS.READY) {
      current = transition(work, WORK_STATUS.RUNNING, { actorRef });
    }
    return { work: current, added: res.added, runId };
  }

  function linkArtifact({ workId, artifactId, actorRef = 'system', meta = {} }) {
    requireWork(workId);
    if (typeof artifactId !== 'string' || artifactId === '') {
      throw workError(WORK_ERROR.INVALID_INPUT, 'artifactId 必填');
    }
    const res = store.addLink({ workId, linkType: 'artifact', refId: artifactId, meta });
    if (res.added) {
      store.appendEvent({
        eventType: 'WorkLinkAdded', actorRef, occurredAt: iso(),
        payload: { linkId: res.linkId, workId, linkType: 'artifact', refId: artifactId, meta },
      });
    }
    return { added: res.added, artifactId };
  }

  function linkProposal({ workId, proposalId, actorRef = 'system', meta = {} }) {
    requireWork(workId);
    if (typeof proposalId !== 'string' || proposalId === '') {
      throw workError(WORK_ERROR.INVALID_INPUT, 'proposalId 必填');
    }
    const res = store.addLink({ workId, linkType: 'proposal', refId: proposalId, meta });
    if (res.added) {
      store.appendEvent({
        eventType: 'WorkLinkAdded', actorRef, occurredAt: iso(),
        payload: { linkId: res.linkId, workId, linkType: 'proposal', refId: proposalId, meta },
      });
    }
    return { added: res.added, proposalId };
  }

  function getLinks(workId, linkType = null) {
    requireWork(workId);
    return store.listLinks(workId, linkType);
  }

  /**
   * 提交评审：running → review_required。
   *
   * 规则：所有关联 Run 必须处于终态；不得有 outcome_unknown。
   */
  function evaluateCriteriaAgainst(work, evidence = null) {
    const workId = work.workId;
    const artifacts = store.listLinks(workId, 'artifact');
    const runs = store.listLinks(workId, 'run');
    const runStatuses = runs.map((l) => ({ runId: l.refId, status: getRunStatus?.(l.refId)?.status ?? null }));
    const allTerminal = runStatuses.length > 0 && runStatuses.every((r) => TERMINAL_RUN_STATUSES.has(r.status));
    return (work.acceptanceCriteria ?? []).map((c) => {
      let satisfied = false; let reason = null; const refs = [];
      switch (c.verificationKind) {
        case 'artifact_exists':
          satisfied = artifacts.length > 0; refs.push(...artifacts.map((a) => a.refId));
          if (!satisfied) reason = '没有关联 Artifact';
          break;
        case 'artifact_hash_valid': {
          if (artifacts.length === 0) { reason = '没有可校验 Hash 的 Artifact'; break; }
          refs.push(...artifacts.map((a) => a.refId));
          if (evidence) {
            const list = evidence.artifacts ?? [];
            satisfied = list.length > 0 && list.every((a) => a.valid === true);
            if (!satisfied) reason = 'Artifact 实际内容/Hash 校验失败或不可用';
            break;
          }
          if (typeof artifactVerifier !== 'function') { return { ...c, status: 'unverified', evidenceRefs: [], unmetReason: '未配置 Artifact 校验器' }; }
          const checks = artifacts.map((a) => {
            try { return artifactVerifier({ workId, artifactId: a.refId }) === true; } catch { return false; }
          });
          satisfied = checks.length > 0 && checks.every(Boolean);
          if (!satisfied) reason = 'Artifact 内容/Hash 校验失败';
          break;
        }
        case 'run_terminal':
          satisfied = allTerminal; refs.push(...runs.map((r) => r.refId));
          if (!satisfied) reason = 'Run 未全部终态';
          break;
        case 'source_hash_match': {
          if (!work.contextManifestId) { reason = '缺少 Context Manifest'; break; }
          refs.push(work.contextManifestId);
          if (evidence) {
            const sources = evidence.sources ?? [];
            satisfied = evidence.manifestValid === true && sources.length > 0 && sources.every((x) => x.verified === true);
            if (!satisfied) reason = '来源当前内容与 Manifest Hash 不一致或未验证';
            break;
          }
          if (typeof sourceVerifier !== 'function') { return { ...c, status: 'unverified', evidenceRefs: [], unmetReason: '未配置来源 Hash 校验器' }; }
          try { const r = sourceVerifier({ workId, manifestId: work.contextManifestId }); satisfied = r === true || r?.verified === true; } catch { satisfied = false; }
          if (!satisfied) reason = '来源 Hash 与 Manifest 不一致或无法验证';
          break;
        }
        case 'tool_invocation_evidence': {
          if (evidence) {
            if (evidence.toolEvidenceAvailable !== true) { return { ...c, status: 'unverified', evidenceRefs: [], unmetReason: 'Tool Journal 不可用' }; }
            const invocations = (evidence.toolInvocations ?? []).filter((i) => i.outcome === 'succeeded');
            satisfied = invocations.length > 0;
            refs.push(...invocations.map((i) => i.invocationId).filter(Boolean));
            if (!satisfied) reason = '没有真实完成的 Tool Invocation';
            break;
          }
          if (typeof toolInvocationLookup !== 'function') { return { ...c, status: 'unverified', evidenceRefs: [], unmetReason: '未配置 Tool Journal 查询' }; }
          const invocations = [];
          for (const r of runs) {
            try {
              const list = toolInvocationLookup({ runId: r.refId }) ?? [];
              for (const inv of list) if ((inv.outcome ?? inv.status) === 'succeeded') invocations.push(inv);
            } catch { /* 查询失败 → 不满足 */ }
          }
          satisfied = invocations.length > 0;
          refs.push(...invocations.map((i) => i.invocationId).filter(Boolean));
          if (!satisfied) reason = '没有真实完成的 Tool Invocation';
          break;
        }
        case 'manual_review':
          satisfied = false; reason = '等待独立人工复核';
          return { ...c, status: 'manual_review_required', evidenceRefs: [], unmetReason: reason };
        default:
          reason = '未知验证方式';
      }
      return { ...c, status: satisfied ? 'satisfied' : 'unmet', evidenceRefs: refs.filter(Boolean), unmetReason: reason };
    });
  }

  function evaluateAcceptanceCriteria({ workId, evidence = null }) {
    const work = requireWork(workId);
    const criteria = evaluateCriteriaAgainst(work, evidence);
    store.setAcceptanceCriteria(workId, criteria, work.criteriaFrozenAt ?? iso());
    store.appendEvent({ eventType: 'WorkAcceptanceCriteriaEvaluated', actorRef: 'system', occurredAt: iso(), payload: { workId, criteria } });
    return criteria;
  }

  function assertEvidenceAcceptable(evidence, { requireModel = false } = {}) {
    if (!evidence || !evidence.snapshot) throw workError(WORK_ERROR.EVIDENCE_REQUIRED, '缺少 Evidence Snapshot');
    const snap = evidence.snapshot;
    if (evidence.snapshotHash && evidence.snapshotHashValid !== true) {
      throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Evidence Snapshot Hash 校验失败');
    }
    if (snap.manifest && snap.manifest.valid !== true) throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Context Manifest 校验失败');
    const badSources = (snap.sources ?? []).filter((x) => x.verified !== true);
    if (badSources.length > 0) throw workError(WORK_ERROR.SOURCE_UNVERIFIED, '来源未通过实时验证', { sources: badSources.map((x) => x.sourceId) });
    const badArtifacts = (snap.artifacts ?? []).filter((x) => x.valid !== true);
    if (badArtifacts.length > 0) throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Artifact 实际 Hash/内容校验失败', { artifacts: badArtifacts.map((x) => x.artifactId) });
    const badRuns = (snap.runs ?? []).filter((x) => x.available !== true || !['completed', 'failed', 'cancelled'].includes(x.status) || x.outcomeUnknown === true);
    if (badRuns.length > 0) throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Run 证据不可用或含 UNKNOWN', { runs: badRuns.map((x) => x.runId) });
    if (snap.toolEvidenceAvailable !== true || snap.toolEvidenceTruncated === true) {
      throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Tool Journal 不可用或被截断');
    }
    if (snap.modelEvidenceAvailable !== true || snap.modelEvidenceStatus === 'conflict') {
      throw workError(WORK_ERROR.EVIDENCE_INVALID, `Model Request Evidence 不可用或不一致（${snap.modelEvidenceStatus ?? 'unavailable'}）`);
    }
    const badToolResults = (snap.toolInvocations ?? []).filter((x) => x.outcome === 'succeeded' && (!x.resultHash || x.resultState !== 'available'));
    if (badToolResults.length > 0) {
      throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Tool Result 缺失或 Hash 不可验证', { invocations: badToolResults.map((x) => x.invocationId) });
    }
  }

  function submitForReview({ workId, actorRef = 'system', evidence = null }) {
    const work = requireWork(workId);
    if (!evidence && typeof sourceVerifier === 'function') {
      throw workError(WORK_ERROR.EVIDENCE_REQUIRED, '必须先用实时来源/成果证据验证（finalizeEvidence）后再提交评审', { workId });
    }
    const runs = store.listLinks(workId, 'run');
    if (runs.length === 0) {
      throw workError(WORK_ERROR.RUN_LINK_REQUIRED, '提交评审前必须有至少一个关联 Run', { workId });
    }
    if (typeof getRunStatus !== 'function') {
      throw workError(WORK_ERROR.RUN_LINK_REQUIRED, '未配置 Run 状态查询，无法确认 Run 是否终态');
    }
    for (const link of runs) {
      const run = getRunStatus(link.refId);
      if (!run) {
        throw workError(WORK_ERROR.RUN_LINK_REQUIRED, `Run 不存在：${link.refId}`, { workId, runId: link.refId });
      }
      if (!TERMINAL_RUN_STATUSES.has(run.status)) {
        throw workError(
          WORK_ERROR.RUN_NOT_TERMINAL,
          `Run ${link.refId} 尚未终态（${run.status}），不能提交评审`,
          { workId, runId: link.refId, status: run.status },
        );
      }
      if (run.status === 'outcome_unknown') {
        throw workError(
          WORK_ERROR.RUN_OUTCOME_UNKNOWN,
          `Run ${link.refId} 结果不确定（outcome_unknown）：必须先人工核实，不能当作完成`,
          { workId, runId: link.refId },
        );
      }
    }
    if (evidence) {
      if (evidence.workId !== workId) throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Evidence Snapshot 不属于该 WorkPackage', { workId });
      assertEvidenceAcceptable(evidence);
    }
    const criteria = evaluateAcceptanceCriteria({ workId, evidence: evidence?.snapshot ?? null });
    const unmet = criteria.filter((c) => c.required && c.status !== 'satisfied' && c.verificationKind !== 'manual_review');
    if (unmet.length > 0) {
      throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_UNMET,
        `Acceptance Criteria 未满足：${unmet.map((c) => c.criterionId).join(', ')}`, { workId, unmet });
    }
    return transition(work, WORK_STATUS.REVIEW_REQUIRED, { actorRef });
  }

  /** 标记阻塞 / 失败（running 期）。 */
  function markBlocked({ workId, reason = '', actorRef = 'system' }) {
    const work = requireWork(workId);
    return transition(work, WORK_STATUS.BLOCKED, { actorRef, outcomeNote: reason || null });
  }
  function markFailed({ workId, reason = '', actorRef = 'system' }) {
    const work = requireWork(workId);
    return transition(work, WORK_STATUS.FAILED, { actorRef, outcomeNote: reason || null });
  }
  function cancel({ workId, reason = '', actorRef = 'system' }) {
    const work = requireWork(workId);
    return transition(work, WORK_STATUS.CANCELLED, { actorRef, outcomeNote: reason || null });
  }

  /** 重新打开评审（review_required → running）。 */
  function reopen({ workId, actorRef = 'system' }) {
    const work = requireWork(workId);
    return transition(work, WORK_STATUS.RUNNING, { actorRef });
  }

  // ---- 独立复核（POC-12.3）----
  function stableHash(value) {
    const sort = (v) => Array.isArray(v) ? v.map(sort) : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
    return crypto.createHash('sha256').update(JSON.stringify(sort(value))).digest('hex');
  }
  function criteriaDefinitionHash(work) {
    return stableHash((work.acceptanceCriteria ?? []).map((c) => ({
      criterionId: c.criterionId, description: c.description, verificationKind: c.verificationKind,
      required: c.required !== false, requiredEvidence: c.requiredEvidence ?? [],
    })));
  }
  /**
   * POC-12.5：异步 Evidence Finalization。
   * 重新授权、重新读取来源（经 Knowledge Source Service / Obsidian CLI），
   * 对实际正文重算 SHA-256，并与 Artifact / Tool Journal / Run 事实一起固化。
   */
  async function finalizeEvidence({ workId, actorContext = null, authorizeSource = null, readSource = null, actorRef = 'system' } = {}) {
    const work = requireWork(workId);
    const problems = [];
    let manifest = null;
    let manifestValid = false;
    const sources = [];
    if (work.contextManifestId) {
      const m = store.getManifest(work.contextManifestId);
      if (!m) { problems.push('MANIFEST_MISSING'); }
      else {
        manifest = { manifestId: m.manifestId, manifestHash: m.manifestHash, workId: m.workId };
        manifestValid = m.workId === workId && manifestHashOf(m.payload) === m.manifestHash;
        if (!manifestValid) problems.push('MANIFEST_HASH_MISMATCH');
        const allowed = new Set(work.allowedSourceIds ?? []);
        for (const ref of m.payload?.sources ?? []) {
          const sourceId = String(ref.sourceId ?? '');
          const rel = String(ref.relativePath ?? '');
          const expectedHash = String(ref.contentHash ?? '');
          let verified = false; let actualHash = null; let reason = null; let decisionRef = null;
          if (!allowed.has(sourceId)) reason = 'SOURCE_NOT_IN_ALLOWED_SCOPE';
          else if (typeof authorizeSource !== 'function' || typeof readSource !== 'function') reason = 'SOURCE_VERIFIER_UNAVAILABLE';
          else {
            try {
              const decision = await authorizeSource({ actorContext, work, sourceId });
              decisionRef = decision?.decisionId ?? null;
              if (!decision || decision.outcome !== 'allow') reason = `SOURCE_DENIED:${(decision?.reasonCodes ?? []).join('+')}`;
              else {
                const doc = await readSource({ sourceId, path: rel, work });
                if (!doc || typeof doc.content !== 'string') reason = 'SOURCE_CONTENT_UNAVAILABLE';
                else {
                  actualHash = sha256Hex(doc.content);
                  verified = actualHash === expectedHash;
                  if (!verified) reason = 'SOURCE_HASH_MISMATCH';
                }
              }
            } catch (error) { reason = `SOURCE_READ_FAILED:${error?.code ?? 'ERROR'}`; }
          }
          sources.push({
            sourceId, path: rel, expectedHash, actualHash, verified,
            decision: verified ? 'verified' : 'unverified', reason, decisionRef,
            verifiedAt: iso(), verificationId: `sv-${crypto.randomBytes(6).toString('hex')}`,
          });
          if (!verified) problems.push(`SOURCE_UNVERIFIED:${sourceId}`);
        }
      }
    } else {
      problems.push('MANIFEST_MISSING');
    }

    const artifacts = store.listLinks(workId, 'artifact').map((x) => {
      let actual = null; let unavailable = null;
      try {
        actual = typeof artifactSnapshot === 'function' ? artifactSnapshot({ workId, artifactId: x.refId }) : null;
        if (!actual) unavailable = 'ARTIFACT_UNAVAILABLE';
      } catch { unavailable = 'ARTIFACT_READ_FAILED'; }
      if (unavailable) problems.push(`ARTIFACT_UNVERIFIED:${x.refId}`);
      return { artifactId: x.refId, meta: x.meta ?? {}, actual, valid: actual?.valid === true, unavailable };
    });

    const runLinks = store.listLinks(workId, 'run');
    const runs = runLinks.map((x) => {
      let run = null;
      try { run = getRunStatus?.(x.refId) ?? null; } catch { run = null; }
      if (!run) problems.push(`RUN_UNAVAILABLE:${x.refId}`);
      return {
        runId: x.refId, available: Boolean(run), status: run?.status ?? null,
        principalId: run?.principalId ?? null, membershipId: run?.membershipId ?? null,
        committeeId: run?.committeeId ?? null, engineBuildHash: run?.engineBuildHash ?? null,
        outcomeUnknown: run?.status === 'outcome_unknown',
      };
    });

    let toolEvidenceStatus = typeof toolInvocationLookup === 'function' ? 'available' : 'unavailable';
    const toolInvocations = [];
    let toolEvidenceTruncated = false;
    if (toolEvidenceStatus === 'available') {
      for (const link of runLinks) {
        try {
          const result = toolInvocationLookup({ runId: link.refId });
          const list = Array.isArray(result) ? result : (result?.invocations ?? []);
          if (result?.truncated === true || result?.complete === false) toolEvidenceTruncated = true;
          for (const inv of list) {
            const invId = String(inv.invocationId ?? '');
            if (!invId.startsWith(`inv-${link.refId}-`) && inv.runId !== link.refId) continue;
            const outcome = inv.outcome ?? inv.status ?? null;
            toolInvocations.push({
              runId: link.refId, invocationId: invId || null, toolId: inv.toolId ?? null, outcome,
              authorizationDecisionRef: inv.authorizationDecisionRef ?? inv.approvalId ?? inv.permitId ?? null,
              resultRef: inv.resultRef ?? null,
              resultHash: inv.resultHash ?? null,
              resultState: inv.resultState ?? (outcome === 'succeeded' ? (inv.resultHash ? 'available' : 'missing') : (outcome === 'outcome_unknown' ? 'unknown' : 'no_result')),
              startedAt: inv.startedAt ?? null,
              finishedAt: inv.finishedAt ?? null,
              permitId: inv.permitId ?? null,
              permitConsumed: inv.permitConsumed ?? null,
              requestFingerprint: inv.requestFingerprint ?? null,
              recoverable: ['succeeded', 'failed', 'outcome_unknown', 'started'].includes(outcome),
            });
          }
        } catch (error) {
          toolEvidenceStatus = 'unavailable';
          problems.push(`TOOL_JOURNAL_READ_FAILED:${link.refId}`);
          break;
        }
      }
    } else {
      problems.push('TOOL_JOURNAL_UNAVAILABLE');
    }
    const corruptToolResults = toolInvocations.filter((x) => x.resultState === 'corrupt');
    if (corruptToolResults.length > 0) {
      toolEvidenceStatus = 'unavailable';
      for (const c of corruptToolResults) problems.push(`TOOL_RESULT_CORRUPT:${c.runId}:${c.invocationId ?? 'unknown'}`);
    }
    const toolEvidenceAvailable = toolEvidenceStatus === 'available' && !toolEvidenceTruncated;

    // POC-12.9：Parent-Owned Model Evidence Collector 三事实源逐 Request ID 对账；状态单调聚合。
    const MODEL_STATUS_RANK = { no_requests: 0, available: 1, conflict: 2, unavailable: 3 };
    let modelEvidenceStatus = runLinks.length === 0 ? 'no_requests' : 'no_requests';
    const modelReconciliations = [];
    const modelRequests = [];
    if (modelEvidenceCollector) {
      for (const link of runLinks) {
        try {
          const collected = modelEvidenceCollector.collect({ runId: link.refId, sessionId: `session-${link.refId}` });
          const summary = {
            runId: link.refId,
            status: collected.status,
            conflicts: collected.conflicts,
            ledgerStatus: collected.ledgerStatus,
            sessionStatus: collected.sessionStatus,
            eventsStatus: collected.eventsStatus,
            unavailableSources: collected.unavailableSources ?? [],
            settlementsAvailable: collected.settlementsAvailable === true,
            ledgerVersion: collected.ledgerVersion ?? null,
            ledgerRequestCount: collected.ledgerRequestCount,
            modelTurnCount: collected.modelTurnCount,
            eventRequestCount: collected.eventRequestCount ?? 0,
          };
          modelReconciliations.push(summary);
          const mappedStatus = collected.status === 'consistent' ? 'available' : collected.status;
          if ((MODEL_STATUS_RANK[mappedStatus] ?? 3) > (MODEL_STATUS_RANK[modelEvidenceStatus] ?? 0)) {
            modelEvidenceStatus = mappedStatus;
          }
          if (collected.status === 'unavailable') {
            problems.push(`MODEL_EVIDENCE_UNAVAILABLE:${link.refId}:${(collected.unavailableSources ?? []).join('+') || 'unknown'}`);
            continue;
          }
          if (collected.status === 'conflict') {
            for (const c of collected.conflicts) problems.push(`MODEL_RECONCILE_CONFLICT:${link.refId}:${c.requestId ?? '-'}:${c.flag}`);
          }
          for (const rec of collected.records) {
            modelRequests.push({
              runId: link.refId, sessionId: rec.sessionId, requestId: rec.requestId, turn: rec.turn,
              provider: rec.providerId, parentProviderId: rec.parentProviderId ?? null,
              ledgerProviderId: rec.ledgerProviderId ?? null, providerVerified: rec.providerVerified,
              state: rec.turnState, ledgerState: rec.ledgerState, ledgerUnknown: rec.ledgerUnknown,
              ledgerSettled: rec.ledgerSettled ?? null, ledgerDispatchStarted: rec.ledgerDispatchStarted ?? null,
              ledgerUsage: rec.ledgerUsage ?? null, ledgerUsageSource: rec.ledgerUsageSource ?? null,
              providerResultState: rec.providerResultState,
              responseRef: rec.responseRef, responseHash: rec.responseHash,
              actionSnapshotId: rec.actionSnapshotId, actionHash: rec.actionHash,
              engineBuildHash: rec.engineBuildHash, usage: rec.usage,
              dispatchedInEvents: rec.dispatchedInEvents, flags: rec.flags, consistent: rec.consistent,
            });
          }
        } catch {
          modelEvidenceStatus = 'unavailable';
          modelReconciliations.push({ runId: link.refId, status: 'unavailable', conflicts: [], unavailableSources: ['collector_exception'] });
          problems.push(`MODEL_EVIDENCE_UNAVAILABLE:${link.refId}`);
        }
      }
    } else if (runLinks.length > 0) {
      // 没有 Collector 就不能证明 Model Evidence 一致 → fail-closed。
      modelEvidenceStatus = 'unavailable';
      problems.push('MODEL_EVIDENCE_UNAVAILABLE:COLLECTOR_NOT_CONFIGURED');
      for (const link of runLinks) {
        modelReconciliations.push({ runId: link.refId, status: 'unavailable', conflicts: [], unavailableSources: ['collector_not_configured'] });
      }
    }
    const modelEvidenceAvailable = ['available', 'no_requests'].includes(modelEvidenceStatus)
      && !problems.some((p) => p.startsWith('MODEL_RECONCILE_CONFLICT'));
    const criteriaEvaluation = evaluateCriteriaAgainst(work, { manifestValid, sources, artifacts, runs, toolInvocations, toolEvidenceAvailable });
    const snapshot = {
      schemaVersion: 2,
      workId,
      finalizedAt: iso(),
      manifest: manifest ? { ...manifest, valid: manifestValid } : null,
      sources, artifacts, runs, toolInvocations, toolEvidenceStatus, toolEvidenceAvailable, toolEvidenceTruncated,
      modelEvidenceStatus, modelEvidenceAvailable, modelReconciliations, modelRequests,
      criteria: {
        definitionHash: criteriaDefinitionHash(work),
        evaluationHash: criteriaDefinitionHash({ ...work, acceptanceCriteria: criteriaEvaluation }),
        evaluation: criteriaEvaluation,
      },
      engineBuildHashes: [...new Set(runs.map((r) => r.engineBuildHash).filter(Boolean))],
      problems,
    };
    // Evidence Hash 覆盖稳定事实（不含 finalizedAt / verificationId / decisionRef 等易变字段），
    // 这样 Complete 前重新验证只要事实未变就与 Review 绑定 Hash 一致。
    const digest = {
      schemaVersion: snapshot.schemaVersion,
      workId: snapshot.workId,
      manifest: snapshot.manifest ? { manifestId: snapshot.manifest.manifestId, manifestHash: snapshot.manifest.manifestHash, valid: snapshot.manifest.valid } : null,
      sources: snapshot.sources.map((x) => ({ sourceId: x.sourceId, path: x.path, expectedHash: x.expectedHash, actualHash: x.actualHash, verified: x.verified, reason: x.reason })),
      artifacts: snapshot.artifacts.map((x) => ({ artifactId: x.artifactId, valid: x.valid, sha256: x.actual?.sha256 ?? null, size: x.actual?.size ?? null, unavailable: x.unavailable })),
      runs: snapshot.runs.map((x) => ({ runId: x.runId, available: x.available, status: x.status, principalId: x.principalId, membershipId: x.membershipId, committeeId: x.committeeId, engineBuildHash: x.engineBuildHash, outcomeUnknown: x.outcomeUnknown })),
      toolInvocations: snapshot.toolInvocations.map((x) => ({
        runId: x.runId, invocationId: x.invocationId, toolId: x.toolId, outcome: x.outcome,
        authorizationDecisionRef: x.authorizationDecisionRef, permitId: x.permitId, permitConsumed: x.permitConsumed,
        resultRef: x.resultRef, resultHash: x.resultHash, resultState: x.resultState,
        startedAt: x.startedAt, finishedAt: x.finishedAt, requestFingerprint: x.requestFingerprint,
      })).sort((a, b) => String(a.invocationId).localeCompare(String(b.invocationId))),
      toolEvidenceStatus: snapshot.toolEvidenceStatus,
      toolEvidenceAvailable: snapshot.toolEvidenceAvailable,
      toolEvidenceTruncated: snapshot.toolEvidenceTruncated,
      modelEvidenceStatus: snapshot.modelEvidenceStatus,
      modelEvidenceAvailable: snapshot.modelEvidenceAvailable,
      modelReconciliations: snapshot.modelReconciliations.map((x) => ({
        runId: x.runId, status: x.status, conflicts: x.conflicts,
        ledgerStatus: x.ledgerStatus, sessionStatus: x.sessionStatus, eventsStatus: x.eventsStatus,
        unavailableSources: x.unavailableSources ?? [], settlementsAvailable: x.settlementsAvailable === true,
        ledgerVersion: x.ledgerVersion ?? null,
        ledgerRequestCount: x.ledgerRequestCount, modelTurnCount: x.modelTurnCount, eventRequestCount: x.eventRequestCount,
      })).sort((a, b) => String(a.runId).localeCompare(String(b.runId))),
      modelRequests: snapshot.modelRequests.map((x) => ({
        runId: x.runId, sessionId: x.sessionId, requestId: x.requestId, turn: x.turn,
        state: x.state, ledgerState: x.ledgerState, ledgerUnknown: x.ledgerUnknown,
        ledgerSettled: x.ledgerSettled, ledgerDispatchStarted: x.ledgerDispatchStarted,
        ledgerUsage: x.ledgerUsage ?? null, ledgerUsageSource: x.ledgerUsageSource ?? null,
        provider: x.provider, parentProviderId: x.parentProviderId ?? null,
        ledgerProviderId: x.ledgerProviderId ?? null, providerVerified: x.providerVerified,
        providerResultState: x.providerResultState,
        responseRef: x.responseRef, responseHash: x.responseHash,
        actionSnapshotId: x.actionSnapshotId, actionHash: x.actionHash,
        engineBuildHash: x.engineBuildHash, usage: x.usage ?? null,
        dispatchedInEvents: x.dispatchedInEvents, flags: x.flags, consistent: x.consistent,
      })).sort((a, b) => `${a.runId}:${a.requestId}`.localeCompare(`${b.runId}:${b.requestId}`)),
      criteria: { definitionHash: snapshot.criteria.definitionHash, evaluation: snapshot.criteria.evaluation.filter((c) => c.verificationKind !== 'manual_review') },
      problems: [...snapshot.problems].sort(),
    };
    const evidenceHash = stableHash(digest);
    const snapshotId = `wev-${crypto.randomBytes(8).toString('hex')}`;
    const snapshotHash = sha256Hex(canonicalJson(snapshot));
    const finalizedAt = iso();
    const eventId = `wev-ev-${crypto.randomBytes(8).toString('hex')}`;
    // Snapshot + Finalization Event 必须原子提交（Work Store 单事务）
    store.insertEvidenceSnapshotWithEvent({
      snapshotId, workId, evidenceHash, snapshotHash, snapshot, createdAt: finalizedAt,
      event: {
        eventId, eventType: 'WorkEvidenceFinalized', actorRef, occurredAt: finalizedAt,
        payload: {
          snapshotId, workId, evidenceHash, snapshotHash, manifestValid,
          sourcesVerified: sources.filter((x) => x.verified).length, sourcesTotal: sources.length,
          artifactsValid: artifacts.filter((x) => x.valid).length, artifactsTotal: artifacts.length,
          toolEvidenceAvailable, modelEvidenceAvailable, problems,
        },
      },
    });
    return { snapshotId, workId, evidenceHash, snapshotHash, snapshotHashValid: true, snapshot };
  }

  function buildEvidenceSnapshot(workId) {
    const work = requireWork(workId);
    const artifacts = store.listLinks(workId, 'artifact').map((x) => ({
      refId: x.refId, meta: x.meta ?? {},
      actual: typeof artifactSnapshot === 'function' ? artifactSnapshot({ workId, artifactId: x.refId }) : null,
    }));
    const runs = store.listLinks(workId, 'run').map((x) => {
      const run = getRunStatus?.(x.refId);
      return { refId: x.refId, status: run?.status ?? null, principalId: run?.principalId ?? null, engineBuildHash: run?.engineBuildHash ?? null };
    });
    const toolInvocations = [];
    for (const link of store.listLinks(workId, 'run')) {
      try {
        for (const inv of toolInvocationLookup?.({ runId: link.refId }) ?? []) {
          toolInvocations.push({ runId: link.refId, invocationId: inv.invocationId ?? inv.id ?? null, toolId: inv.toolId ?? null, outcome: inv.outcome ?? inv.status ?? null, authorizationDecisionRef: inv.authorizationDecisionRef ?? null });
        }
      } catch { /* evidence stays partial, hash records absence */ }
    }
    const manifest = work.contextManifestId ? store.getManifest?.(work.contextManifestId) : null;
    let sourceVerification = null;
    try {
      const events = store.listEvents?.() ?? [];
      sourceVerification = [...events].reverse().find((e) => e.eventType === 'WorkSourceVerified' && e.payload?.workId === workId)?.payload ?? null;
    } catch { /* evidence absent */ }
    return {
      schemaVersion: 1,
      workId,
      criteria: criteriaDefinitionHash(work), artifacts, runs, toolInvocations,
      manifestId: work.contextManifestId ?? null, manifestHash: manifest?.manifestHash ?? null,
      sourceVerification, sourceIds: (manifest?.payload?.sources ?? []).map((s) => s.sourceId ?? null),
      engineBuildHashes: runs.map((r) => r.engineBuildHash).filter(Boolean),
    };
  }
  function evidenceSnapshotHash(workId) { return stableHash(buildEvidenceSnapshot(workId)); }

  /**
   * 创建独立复核记录。禁止布尔审批。
   * Reviewer 必须：非执行 Agent、有 Active Membership、有 knowledge.work.review 授权。
   */
  function submitReview({ workId, actorContext, decision = 'approved', comment = '', evidence = null } = {}) {
    const work = requireWork(workId);
    if (work.status !== WORK_STATUS.REVIEW_REQUIRED) {
      throw workError(WORK_ERROR.INVALID_TRANSITION, `只有 review_required 可复核（当前 ${work.status}）`, { workId, status: work.status });
    }
    if (!actorContext || typeof actorContext.principalId !== 'string' || actorContext.principalId === '') {
      throw workError(WORK_ERROR.INVALID_INPUT, '复核需要 actorContext');
    }
    if (!['approved', 'rejected'].includes(decision)) {
      throw workError(WORK_ERROR.INVALID_INPUT, `非法复核决定：${decision}`);
    }
    const agentPrincipals = new Set();
    const creator = String(work.createdBy ?? '').replace(/^principal:/, '');
    if (creator) agentPrincipals.add(creator);
    for (const link of store.listLinks(workId, 'run')) {
      const run = getRunStatus?.(link.refId);
      if (run?.principalId) agentPrincipals.add(run.principalId);
    }
    if (agentPrincipals.has(actorContext.principalId)) {
      throw workError(WORK_ERROR.REVIEWER_IS_AGENT, '执行 Agent 不能复核自己的成果', { workId, principalId: actorContext.principalId });
    }
    if (typeof getMembership !== 'function') throw workError(WORK_ERROR.INVALID_INPUT, '未配置 Membership 查询');
    const membership = getMembership({ principalId: actorContext.principalId, committeeId: work.committeeId });
    if (!membership || membership.status !== 'active') {
      throw workError(WORK_ERROR.REVIEWER_NOT_MEMBER, '复核人没有该委员会的有效 Membership', { workId, principalId: actorContext.principalId });
    }
    if (typeof authorizeReview !== 'function') throw workError(WORK_ERROR.REVIEW_UNAUTHORIZED, '未配置复核授权');
    const authorization = authorizeReview({ actorContext, work, action: 'knowledge.work.review' });
    if (!authorization || authorization.outcome !== 'allow') {
      throw workError(WORK_ERROR.REVIEW_UNAUTHORIZED, `复核授权被拒绝：${(authorization?.reasonCodes ?? []).join(',')}`,
        { workId, principalId: actorContext.principalId });
    }
    if (!evidence && typeof sourceVerifier === 'function') {
      throw workError(WORK_ERROR.EVIDENCE_REQUIRED, '必须先用实时证据验证（finalizeEvidence）后再提交复核', { workId });
    }
    if (evidence && evidence.workId !== workId) {
      throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Evidence Snapshot 不属于该 WorkPackage', { workId });
    }
    if (evidence) assertEvidenceAcceptable(evidence, { requireModel: evidence.snapshot.modelEvidenceAvailable === true });
    const evaluated = evaluateAcceptanceCriteria({ workId, evidence: evidence?.snapshot ?? null });
    const criteriaSnapshotHash = criteriaDefinitionHash({ ...work, acceptanceCriteria: evaluated });
    const evidenceSnapshot = evidence ? evidence.snapshot : buildEvidenceSnapshot(workId);
    const evidenceHash = evidence ? evidence.evidenceHash : stableHash(evidenceSnapshot);
    const reviewId = `wrev-${crypto.randomBytes(8).toString('hex')}`;
    const authorizationDecisionRef = authorization.decisionRef ?? authorization.policyVersion ?? `mandates:${(authorization.mandateIds ?? []).join(',')}`;
    const reviewInput = {
      reviewId, workId, reviewerPrincipalId: actorContext.principalId, committeeId: work.committeeId,
      membershipId: membership.membershipId, criteriaSnapshotHash, evidenceSnapshotHash: evidenceHash,
      decision, comment: String(comment ?? '').slice(0, 2000), authorizationDecisionRef,
      snapshot: evidenceSnapshot, createdAt: iso(),
    };
    const reviewEvent = {
      eventType: decision === 'approved' ? 'WorkReviewApproved' : 'WorkReviewRejected',
      actorRef: `principal:${actorContext.principalId}`, occurredAt: iso(),
      payload: { reviewId, workId, reviewerPrincipalId: actorContext.principalId, decision, criteriaSnapshotHash, evidenceSnapshotHash: evidenceHash },
    };
    const satisfied = decision === 'approved'
      ? evaluated.map((c) => c.verificationKind === 'manual_review'
        ? { ...c, status: 'satisfied', evidenceRefs: [reviewId], unmetReason: null } : c)
      : evaluated;
    // Review Record + Review Event + Criteria Satisfaction 在同一 Work Store 事务提交
    return store.transaction(() => {
      const record = store.insertReview(reviewInput);
      store.appendEvent(reviewEvent);
      if (decision === 'approved') store.setAcceptanceCriteria(workId, satisfied, work.criteriaFrozenAt ?? iso());
      if (evidence?.snapshotId) store.appendEvent({ eventType: 'WorkReviewEvidenceBound', actorRef: `principal:${actorContext.principalId}`, occurredAt: iso(), payload: { workId, reviewId, snapshotId: evidence.snapshotId, evidenceHash } });
      return record;
    });
  }

  /**
   * 完成：review_required → completed。
   * 必须提供真实独立 Review Record；reviewConfirmed 布尔值不再被接受。
   */
  function complete({ workId, reviewId = null, actorRef = 'system', reviewConfirmed = undefined, evidence = null } = {}) {
    if (reviewConfirmed !== undefined) {
      throw workError(WORK_ERROR.REVIEW_REQUIRED, '不再接受 reviewConfirmed 布尔审批；必须提供独立 reviewId', { workId });
    }
    if (typeof reviewId !== 'string' || reviewId === '') {
      throw workError(WORK_ERROR.REVIEW_REQUIRED, '完成 WorkPackage 需要独立 reviewId', { workId });
    }
    const work = requireWork(workId);
    if (!evidence && typeof sourceVerifier === 'function') {
      throw workError(WORK_ERROR.EVIDENCE_REQUIRED, '完成前必须重新执行实时 Evidence Verification', { workId });
    }
    if (evidence) {
      if (evidence.workId !== workId) throw workError(WORK_ERROR.EVIDENCE_INVALID, 'Evidence Snapshot 不属于该 WorkPackage', { workId });
      assertEvidenceAcceptable(evidence, { requireModel: evidence.snapshot.modelEvidenceAvailable === true });
    }
    const review = store.getReview(reviewId);
    if (!review || review.workId !== workId) {
      throw workError(WORK_ERROR.REVIEW_NOT_FOUND, `复核记录不存在或不属于该 WorkPackage：${reviewId}`, { workId, reviewId });
    }
    if (review.decision !== 'approved') {
      throw workError(WORK_ERROR.REVIEW_REJECTED, '复核未通过，不能完成 WorkPackage', { workId, reviewId });
    }
    // 复核人 Membership 若已撤销，旧 Review 不再可用于完成
    if (typeof getMembership === 'function') {
      const reviewerMembership = getMembership({ principalId: review.reviewerPrincipalId, committeeId: work.committeeId });
      if (!reviewerMembership || reviewerMembership.status !== 'active') {
        throw workError(WORK_ERROR.REVIEWER_NOT_MEMBER, '复核人 Membership 已失效，旧复核记录不能用于完成', { workId, reviewId });
      }
    }
    // POC-13.1：完成时必须再次核验 Reviewer 当前的 knowledge.work.review 授权（active/未过期/同委员会/动作覆盖）
    if (typeof authorizeReviewCurrent === 'function') {
      const current = authorizeReviewCurrent({ reviewerPrincipalId: review.reviewerPrincipalId, work, action: 'knowledge.work.review' });
      if (!current || current.outcome !== 'allow') {
        throw workError(WORK_ERROR.REVIEW_UNAUTHORIZED, '复核人当前授权已失效，旧复核记录不能用于完成', {
          workId, reviewId, reasonCodes: current?.reasonCodes ?? [],
        });
      }
    }
    const currentCriteriaHash = evidence ? evidence.snapshot.criteria.definitionHash : criteriaDefinitionHash(work);
    const currentEvidenceHash = evidence ? evidence.evidenceHash : evidenceSnapshotHash(workId);
    if (currentCriteriaHash !== review.criteriaSnapshotHash) {
      throw workError(WORK_ERROR.REVIEW_STALE, 'Criteria 已变化，旧复核记录失效', { workId, reviewId });
    }
    if (currentEvidenceHash !== review.evidenceSnapshotHash) {
      throw workError(WORK_ERROR.REVIEW_STALE, 'Evidence 已变化，旧复核记录失效', { workId, reviewId });
    }
    const criteria = (work.acceptanceCriteria ?? []).map((c) => c.verificationKind === 'manual_review' && c.status !== 'satisfied'
      ? { ...c, status: 'satisfied', evidenceRefs: [reviewId], unmetReason: null } : c);
    const unmet = criteria.filter((c) => c.required && c.status !== 'satisfied');
    if (unmet.length > 0) {
      throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_UNMET, `Acceptance Criteria 未满足：${unmet.map((c) => c.criterionId).join(', ')}`, { workId, unmet });
    }
    const allowed = WORK_TRANSITIONS[work.status] ?? [];
    if (!allowed.includes(WORK_STATUS.COMPLETED)) {
      throw workError(WORK_ERROR.INVALID_TRANSITION, `不允许的状态转移：${work.status} → completed`, { workId: work.workId, from: work.status, to: WORK_STATUS.COMPLETED });
    }
    const artifacts = store.listLinks(workId, 'artifact');
    const proposals = store.listLinks(workId, 'proposal');
    if (artifacts.length === 0 && proposals.length === 0) {
      throw workError(WORK_ERROR.OUTPUT_REQUIRED, '完成前至少需要一个产出（artifact 或提案）', { workId });
    }
    // 最终 Evidence Snapshot + Review 绑定 + Criteria + Status + Event 在同一 Work Store 事务提交
    return store.transaction(() => {
      store.setAcceptanceCriteria(workId, criteria, work.criteriaFrozenAt ?? iso());
      if (evidence?.snapshotId) {
        store.appendEvent({ eventType: 'WorkEvidenceFinalized', actorRef, occurredAt: iso(), payload: { snapshotId: evidence.snapshotId, workId, evidenceHash: evidence.evidenceHash, phase: 'complete' } });
      }
      store.appendEvent({ eventType: 'WorkPackageReviewBound', actorRef, occurredAt: iso(), payload: { workId, reviewId, evidenceHash: review.evidenceSnapshotHash } });
      return transition(work, WORK_STATUS.COMPLETED, { actorRef });
    });
  }

  function listReviews(workId) { return store.listReviews(workId); }

  return Object.freeze({
    createWorkPackage,
    getWorkPackage,
    finalizeEvidence,
    setAcceptanceCriteria,
    getAcceptanceCriteria,
    evaluateAcceptanceCriteria,
    listWorkPackages,
    setContextManifest,
    getContextManifest,
    prepare,
    linkRun,
    linkArtifact,
    linkProposal,
    getLinks,
    submitForReview,
    submitReview,
    listReviews,
    markBlocked,
    markFailed,
    cancel,
    reopen,
    complete,
  });
}

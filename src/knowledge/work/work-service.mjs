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
import {
  WORK_STATUS, WORK_TRANSITIONS, WORK_ERROR, workError, manifestHashOf,
} from './work-store.mjs';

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
export function createWorkService({ store, getRunStatus = null, artifactVerifier = null, toolInvocationLookup = null, sourceVerifier = null, now = () => Date.now() }) {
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
    acceptanceCriteria = [],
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
  function evaluateAcceptanceCriteria({ workId }) {
    const work = requireWork(workId);
    const artifacts = store.listLinks(workId, 'artifact');
    const runs = store.listLinks(workId, 'run');
    const runStatuses = runs.map((l) => ({ runId: l.refId, status: getRunStatus?.(l.refId)?.status ?? null }));
    const allTerminal = runStatuses.length > 0 && runStatuses.every((r) => TERMINAL_RUN_STATUSES.has(r.status));
    const criteria = (work.acceptanceCriteria ?? []).map((c) => {
      let satisfied = false; let reason = null; const refs = [];
      switch (c.verificationKind) {
        case 'artifact_exists':
          satisfied = artifacts.length > 0; refs.push(...artifacts.map((a) => a.refId));
          if (!satisfied) reason = '没有关联 Artifact';
          break;
        case 'artifact_hash_valid': {
          if (artifacts.length === 0) { reason = '没有可校验 Hash 的 Artifact'; break; }
          refs.push(...artifacts.map((a) => a.refId));
          if (typeof artifactVerifier !== 'function') { reason = '未配置 Artifact 校验器'; break; }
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
          if (typeof sourceVerifier !== 'function') { reason = '未配置来源 Hash 校验器'; break; }
          try { satisfied = sourceVerifier({ workId, manifestId: work.contextManifestId }) === true; } catch { satisfied = false; }
          if (!satisfied) reason = '来源 Hash 与 Manifest 不一致或无法验证';
          break;
        }
        case 'tool_invocation_evidence': {
          if (typeof toolInvocationLookup !== 'function') { reason = '未配置 Tool Journal 查询'; break; }
          const invocations = [];
          for (const r of runs) {
            try {
              const list = toolInvocationLookup({ runId: r.refId }) ?? [];
              for (const inv of list) if (inv.outcome === 'succeeded' || inv.status === 'succeeded') invocations.push(inv);
            } catch { /* 查询失败 → 不满足 */ }
          }
          satisfied = invocations.length > 0;
          refs.push(...invocations.map((i) => i.invocationId).filter(Boolean));
          if (!satisfied) reason = '没有真实完成的 Tool Invocation';
          break;
        }
        case 'manual_review':
          satisfied = false; reason = '等待独立人工复核';
          break;
        default:
          reason = '未知验证方式';
      }
      return { ...c, status: satisfied ? 'satisfied' : 'unmet', evidenceRefs: refs.filter(Boolean), unmetReason: reason };
    });
    store.setAcceptanceCriteria(workId, criteria, work.criteriaFrozenAt ?? iso());
    store.appendEvent({ eventType: 'WorkAcceptanceCriteriaEvaluated', actorRef: 'system', occurredAt: iso(), payload: { workId, criteria } });
    return criteria;
  }

  function submitForReview({ workId, actorRef = 'system' }) {
    const work = requireWork(workId);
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
    const criteria = evaluateAcceptanceCriteria({ workId });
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

  /**
   * 完成：review_required → completed。
   *
   * 需要至少一个产出（artifact / 提案 / report）。report 是链接一类 artifact。
   */
  function complete({ workId, actorRef = 'system', reviewConfirmed = false }) {
    const work = requireWork(workId);
    const criteria = evaluateAcceptanceCriteria({ workId }).map((c) => (
      c.verificationKind === 'manual_review' && reviewConfirmed
        ? { ...c, status: 'satisfied', evidenceRefs: ['manual_review:' + actorRef], unmetReason: null }
        : c
    ));
    const unmet = criteria.filter((c) => c.required && c.status !== 'satisfied');
    if (unmet.length > 0) {
      throw workError(WORK_ERROR.ACCEPTANCE_CRITERIA_UNMET,
        `Acceptance Criteria 未满足：${unmet.map((c) => c.criterionId).join(', ')}`, { workId, unmet });
    }
    store.setAcceptanceCriteria(workId, criteria, work.criteriaFrozenAt ?? iso());
    // 先检查状态是否允许转移到 completed（状态机优先），再检查产出
    const allowed = WORK_TRANSITIONS[work.status] ?? [];
    if (!allowed.includes(WORK_STATUS.COMPLETED)) {
      throw workError(
        WORK_ERROR.INVALID_TRANSITION,
        `不允许的状态转移：${work.status} → completed`,
        { workId: work.workId, from: work.status, to: WORK_STATUS.COMPLETED },
      );
    }
    const artifacts = store.listLinks(workId, 'artifact');
    const proposals = store.listLinks(workId, 'proposal');
    if (artifacts.length === 0 && proposals.length === 0) {
      throw workError(
        WORK_ERROR.OUTPUT_REQUIRED,
        '完成前至少需要一个产出（artifact 或提案）',
        { workId },
      );
    }
    return transition(work, WORK_STATUS.COMPLETED, { actorRef });
  }

  return Object.freeze({
    createWorkPackage,
    getWorkPackage,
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
    markBlocked,
    markFailed,
    cancel,
    reopen,
    complete,
  });
}

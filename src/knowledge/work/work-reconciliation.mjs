// WorkPackage 跨 Store 对账（POC-11.1）。
//
// 背景：WorkPackage 是独立库，通过引用关联 Run / Artifact / Proposal / Manifest。
// 这些 Store 各自有事务，**没有跨库分布式事务**。因此故障下可能出现：
//   - 工单引用了不存在的 Run / Artifact / Proposal
//   - manifest 引用缺失
//   - Run 早已终态但工单还停在 running（或反过来）
//   - Run 是 outcome_unknown 但工单被推到 review
//
// 本模块只做**只读对账**并给出明确分类：
//   - 哪些不一致是「孤儿引用」（引用对象不存在）
//   - 哪些是「状态漂移」（可以安全推进）
//   - 哪些必须人工确认（outcome_unknown 等不确定状态）
//
// 不自动篡改历史事实：`reconcile({ apply: true })` 只记录对账事件
// （work_event: WorkReconciliationObserved），不自动改工单状态。
// 只有「所有关联 Run 终态且无 outcome_unknown」时才给出可推进建议，
// 由调用方显式调用 submitForReview 完成。

import { WORK_STATUS } from './work-store.mjs';

export const RECONCILE_FINDING = Object.freeze({
  RUN_MISSING: 'run_reference_missing',
  ARTIFACT_MISSING: 'artifact_reference_missing',
  PROPOSAL_MISSING: 'proposal_reference_missing',
  MANIFEST_MISSING: 'context_manifest_missing',
  RUN_STILL_ACTIVE: 'run_still_active',
  RUN_OUTCOME_UNKNOWN: 'run_outcome_unknown',
  READY_FOR_REVIEW: 'ready_for_review',
  COMPLETED_WITH_ACTIVE_RUN: 'completed_with_active_run',
  MISSING_OUTPUT: 'missing_output',
});

export const RECONCILE_SEVERITY = Object.freeze({
  ERROR: 'error',
  WARN: 'warn',
  INFO: 'info',
});

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown']);

/**
 * 对账。
 *
 * @param {object} deps
 * @param {object} deps.workStore openWorkStore(...)
 * @param {object|null} deps.runStore  run store（getRun）
 * @param {object|null} deps.knowledgeStore knowledge store（getProposal / getItem）
 * @param {object|null} deps.artifactLookup ({ runId, artifactId }) => boolean
 * @param {function} [deps.now]
 */
export function createWorkReconciler({
  workStore, runStore = null, knowledgeStore = null, artifactLookup = null, now = () => Date.now(),
}) {
  /**
   * 扫描全部工单，返回不一致清单（只读）。
   */
  function scan() {
    const works = workStore.listWorks({});
    const findings = [];

    for (const w of works) {
      const links = workStore.listLinks(w.workId);

      // 1) 上下文清单引用
      if (w.contextManifestId) {
        const m = workStore.getManifest(w.contextManifestId);
        if (!m) {
          findings.push({
            workId: w.workId, code: RECONCILE_FINDING.MANIFEST_MISSING,
            severity: RECONCILE_SEVERITY.ERROR,
            message: `工单引用的上下文清单不存在：${w.contextManifestId}`,
            autoRecoverable: false, requiresManualReview: true,
          });
        }
      } else if (w.status !== WORK_STATUS.DRAFT && w.status !== WORK_STATUS.CANCELLED) {
        findings.push({
          workId: w.workId, code: RECONCILE_FINDING.MANIFEST_MISSING,
          severity: RECONCILE_SEVERITY.ERROR,
          message: '工单已离开 draft 但没有上下文清单',
          autoRecoverable: false, requiresManualReview: true,
        });
      }

      const runLinks = links.filter((l) => l.linkType === 'run');
      const artifactLinks = links.filter((l) => l.linkType === 'artifact');
      const proposalLinks = links.filter((l) => l.linkType === 'proposal');

      // 2) Run 链接
      let activeRuns = 0;
      let unknownRuns = 0;
      for (const link of runLinks) {
        if (!runStore || typeof runStore.getRun !== 'function') continue;
        const run = runStore.getRun(link.refId);
        if (!run) {
          findings.push({
            workId: w.workId, code: RECONCILE_FINDING.RUN_MISSING,
            severity: RECONCILE_SEVERITY.ERROR,
            message: `工单引用的 Run 不存在：${link.refId}`,
            details: { runId: link.refId },
            autoRecoverable: false, requiresManualReview: true,
          });
          continue;
        }
        if (!TERMINAL.has(run.status)) activeRuns += 1;
        if (run.status === 'outcome_unknown') unknownRuns += 1;
      }

      if (unknownRuns > 0) {
        findings.push({
          workId: w.workId, code: RECONCILE_FINDING.RUN_OUTCOME_UNKNOWN,
          severity: RECONCILE_SEVERITY.ERROR,
          message: `${unknownRuns} 个关联 Run 结果不确定（outcome_unknown）：必须人工核实`,
          autoRecoverable: false, requiresManualReview: true,
        });
      }

      if (activeRuns > 0 && (w.status === WORK_STATUS.REVIEW_REQUIRED || w.status === WORK_STATUS.COMPLETED)) {
        findings.push({
          workId: w.workId, code: RECONCILE_FINDING.COMPLETED_WITH_ACTIVE_RUN,
          severity: RECONCILE_SEVERITY.ERROR,
          message: `工单处于 ${w.status}，但仍有 ${activeRuns} 个关联 Run 未终态`,
          autoRecoverable: false, requiresManualReview: true,
        });
      }

      // 3) 可安全推进：running 且所有 Run 已终态且无 outcome_unknown
      if (w.status === WORK_STATUS.RUNNING && runLinks.length > 0
        && activeRuns === 0 && unknownRuns === 0) {
        findings.push({
          workId: w.workId, code: RECONCILE_FINDING.READY_FOR_REVIEW,
          severity: RECONCILE_SEVERITY.INFO,
          message: '所有关联 Run 已终态：可以调用 submitForReview 推进',
          autoRecoverable: true, requiresManualReview: false,
          suggestedAction: 'submitForReview',
        });
      }

      // 4) Artifact / Proposal 链接存在性
      for (const link of artifactLinks) {
        if (typeof artifactLookup !== 'function') continue;
        let exists = false;
        try { exists = artifactLookup({ workId: w.workId, artifactId: link.refId }) === true; }
        catch { exists = false; }
        if (!exists) {
          findings.push({
            workId: w.workId, code: RECONCILE_FINDING.ARTIFACT_MISSING,
            severity: RECONCILE_SEVERITY.WARN,
            message: `工单引用的 Artifact 未找到：${link.refId}`,
            details: { artifactId: link.refId },
            autoRecoverable: false, requiresManualReview: true,
          });
        }
      }
      for (const link of proposalLinks) {
        if (!knowledgeStore || typeof knowledgeStore.getProposal !== 'function') continue;
        const p = knowledgeStore.getProposal(link.refId);
        if (!p) {
          findings.push({
            workId: w.workId, code: RECONCILE_FINDING.PROPOSAL_MISSING,
            severity: RECONCILE_SEVERITY.WARN,
            message: `工单引用的提案不存在：${link.refId}`,
            details: { proposalId: link.refId },
            autoRecoverable: false, requiresManualReview: true,
          });
        }
      }

      // 5) 完成但无任何产出
      if (w.status === WORK_STATUS.COMPLETED && artifactLinks.length === 0 && proposalLinks.length === 0) {
        findings.push({
          workId: w.workId, code: RECONCILE_FINDING.MISSING_OUTPUT,
          severity: RECONCILE_SEVERITY.WARN,
          message: '工单已完成但没有 artifact 或 proposal 记录',
          autoRecoverable: false, requiresManualReview: true,
        });
      }
    }

    const errors = findings.filter((f) => f.severity === RECONCILE_SEVERITY.ERROR);
    return {
      scannedAt: new Date(now()).toISOString(),
      workCount: works.length,
      findingCount: findings.length,
      errorCount: errors.length,
      requiresManualReview: findings.filter((f) => f.requiresManualReview).length,
      findings,
      ok: errors.length === 0,
    };
  }

  /**
   * 应用对账结果：**只记录事件**，不自动改工单状态。
   *
   * 返回可推进的工单列表；由调用方显式调用 submitForReview。
   */
  function reconcile({ actorRef = 'system' } = {}) {
    const report = scan();
    workStore.appendEvent({
      eventType: 'WorkReconciliationObserved',
      actorRef,
      occurredAt: new Date(now()).toISOString(),
      payload: {
        workCount: report.workCount,
        findingCount: report.findingCount,
        errorCount: report.errorCount,
        codes: [...new Set(report.findings.map((f) => f.code))],
        readyForReview: report.findings
          .filter((f) => f.code === RECONCILE_FINDING.READY_FOR_REVIEW)
          .map((f) => f.workId),
      },
    });
    return {
      ...report,
      recorded: true,
      readyForReview: report.findings
        .filter((f) => f.code === RECONCILE_FINDING.READY_FOR_REVIEW)
        .map((f) => f.workId),
    };
  }

  return Object.freeze({ scan, reconcile });
}

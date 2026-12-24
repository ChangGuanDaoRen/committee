// WorkPackage 跨 Store 对账（POC-11.2，Fail-Closed 版）。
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
// 不自动篡改历史事实：`reconcile()` 只记录对账事件
// （work_event: WorkReconciliationObserved），不自动改工单状态。
//
// **Fail-closed**：如果某个检查因为依赖缺失或查询异常无法执行，绝不能报告
// 「正常」。扫描结果必须带 coverage（complete / partial / unavailable），
// 且 `ok` 只有在「无错误 + 所有需要的检查都实际执行」时才为 true。

import { WORK_STATUS, manifestHashOf } from './work-store.mjs';

export const RECONCILE_FINDING = Object.freeze({
  RUN_MISSING: 'run_reference_missing',
  ARTIFACT_MISSING: 'artifact_reference_missing',
  PROPOSAL_MISSING: 'proposal_reference_missing',
  MANIFEST_MISSING: 'context_manifest_missing',
  MANIFEST_HASH_MISMATCH: 'context_manifest_hash_mismatch',
  RUN_OUTCOME_UNKNOWN: 'run_outcome_unknown',
  READY_FOR_REVIEW: 'ready_for_review',
  COMPLETED_WITH_ACTIVE_RUN: 'completed_with_active_run',
  MISSING_OUTPUT: 'missing_output',
  RUN_EXCEEDED_DEADLINE: 'run_exceeded_deadline',
  VERIFICATION_UNAVAILABLE: 'verification_unavailable',
  CHECK_FAILED: 'reconciliation_check_failed',
});

export const RECONCILE_SEVERITY = Object.freeze({
  ERROR: 'error',
  WARN: 'warn',
  INFO: 'info',
});

/** 单项检查状态。 */
export const CHECK_STATUS = Object.freeze({
  PERFORMED: 'performed',
  NOT_APPLICABLE: 'not_applicable',
  UNAVAILABLE: 'unavailable',
  FAILED: 'failed',
});

/** 整体覆盖度。 */
export const RECONCILE_COVERAGE = Object.freeze({
  COMPLETE: 'complete',
  PARTIAL: 'partial',
  UNAVAILABLE: 'unavailable',
});

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown']);

function checkEntry(status, reason = null) {
  return Object.freeze({ status, reason });
}

/**
 * 对账。
 *
 * @param {object} deps
 * @param {object} deps.workStore openWorkStore(...)
 * @param {object|null} deps.runStore  run store（getRun）
 * @param {object|null} deps.knowledgeStore knowledge store（getProposal）
 * @param {function|null} deps.artifactLookup ({ workId, artifactId }) => boolean
 * @param {function} [deps.now]
 * @param {number|null} [deps.staleAfterMs] 显式超时阈值；null = 不做超时判断
 */
export function createWorkReconciler({
  workStore,
  runStore = null,
  knowledgeStore = null,
  artifactLookup = null,
  now = () => Date.now(),
  staleAfterMs = null,
}) {
  if (!workStore || typeof workStore.listWorks !== 'function') {
    throw new Error('对账需要 workStore（提供 listWorks）');
  }
  if (staleAfterMs !== null && (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0)) {
    throw new Error('staleAfterMs 必须是正数或 null（显式阈值，不允许隐式默认）');
  }

  function runStoreAvailable() {
    return runStore && typeof runStore.getRun === 'function';
  }

  function proposalStoreAvailable() {
    return knowledgeStore && typeof knowledgeStore.getProposal === 'function';
  }

  /**
   * 扫描全部工单，返回不一致清单 + 覆盖度（只读）。
   */
  function scan() {
    const findings = [];
    const checkFailures = [];

    // 1) 工单本身
    let works;
    try {
      works = workStore.listWorks({});
    } catch (error) {
      return {
        scannedAt: new Date(now()).toISOString(),
        workCount: 0,
        findingCount: 1,
        errorCount: 0,
        requiresManualReview: 0,
        findings: [{
          code: RECONCILE_FINDING.CHECK_FAILED,
          severity: RECONCILE_SEVERITY.ERROR,
          message: `无法读取 WorkPackage 列表：${error?.message ?? error}`,
          details: null,
          autoRecoverable: false,
          requiresManualReview: true,
        }],
        ok: false,
        verificationUnavailable: true,
        coverage: {
          overall: RECONCILE_COVERAGE.UNAVAILABLE,
          checks: {
            workPackages: checkEntry(CHECK_STATUS.FAILED, String(error?.message ?? error)),
            contextManifest: checkEntry(CHECK_STATUS.UNAVAILABLE, 'workPackages 未读取'),
            runReferences: checkEntry(CHECK_STATUS.UNAVAILABLE, 'workPackages 未读取'),
            artifactReferences: checkEntry(CHECK_STATUS.UNAVAILABLE, 'workPackages 未读取'),
            proposalReferences: checkEntry(CHECK_STATUS.UNAVAILABLE, 'workPackages 未读取'),
          },
        },
      };
    }

    // 2) 依赖可用性与实际需求（先扫描链接，再决定是否算覆盖缺口）
    let runLinkCount = 0;
    let artifactLinkCount = 0;
    let proposalLinkCount = 0;
    let manifestLinkCount = 0;

    const perWork = [];
    for (const w of works) {
      let links;
      try {
        links = workStore.listLinks(w.workId);
      } catch (error) {
        checkFailures.push({
          scope: 'listLinks',
          workId: w.workId,
          message: String(error?.message ?? error),
        });
        continue;
      }
      const runLinks = links.filter((l) => l.linkType === 'run');
      const artifactLinks = links.filter((l) => l.linkType === 'artifact');
      const proposalLinks = links.filter((l) => l.linkType === 'proposal');
      runLinkCount += runLinks.length;
      artifactLinkCount += artifactLinks.length;
      proposalLinkCount += proposalLinks.length;
      if (w.contextManifestId) manifestLinkCount += 1;
      perWork.push({ work: w, runLinks, artifactLinks, proposalLinks });
    }

    const runAvailable = runStoreAvailable();
    const proposalAvailable = proposalStoreAvailable();
    const artifactAvailable = typeof artifactLookup === 'function';

    if (!runAvailable && runLinkCount > 0) {
      findings.push({
        code: RECONCILE_FINDING.VERIFICATION_UNAVAILABLE,
        severity: RECONCILE_SEVERITY.WARN,
        message: `runStore 不可用：${runLinkCount} 个 Run 引用未检查`,
        details: { missingDependency: 'runStore', affectedLinks: runLinkCount },
        autoRecoverable: false,
        requiresManualReview: true,
      });
    }
    if (!artifactAvailable && artifactLinkCount > 0) {
      findings.push({
        code: RECONCILE_FINDING.VERIFICATION_UNAVAILABLE,
        severity: RECONCILE_SEVERITY.WARN,
        message: `artifactLookup 不可用：${artifactLinkCount} 个 Artifact 引用未检查`,
        details: { missingDependency: 'artifactLookup', affectedLinks: artifactLinkCount },
        autoRecoverable: false,
        requiresManualReview: true,
      });
    }
    if (!proposalAvailable && proposalLinkCount > 0) {
      findings.push({
        code: RECONCILE_FINDING.VERIFICATION_UNAVAILABLE,
        severity: RECONCILE_SEVERITY.WARN,
        message: `knowledgeStore 不可用：${proposalLinkCount} 个提案引用未检查`,
        details: { missingDependency: 'knowledgeStore', affectedLinks: proposalLinkCount },
        autoRecoverable: false,
        requiresManualReview: true,
      });
    }

    let manifestCheckFailed = false;

    for (const entry of perWork) {
      const { work: w, runLinks, artifactLinks, proposalLinks } = entry;

      // 3) 上下文清单引用
      if (w.contextManifestId) {
        try {
          const m = workStore.getManifest(w.contextManifestId);
          if (!m) {
            findings.push({
              workId: w.workId, code: RECONCILE_FINDING.MANIFEST_MISSING,
              severity: RECONCILE_SEVERITY.ERROR,
              message: `工单引用的上下文清单不存在：${w.contextManifestId}`,
              autoRecoverable: false, requiresManualReview: true,
            });
          } else {
            // 清单内容必须与记录的 Hash 一致：不一致说明被篡改或迁移损坏
            const recomputed = manifestHashOf(m.payload);
            if (recomputed !== m.manifestHash) {
              findings.push({
                workId: w.workId, code: RECONCILE_FINDING.MANIFEST_HASH_MISMATCH,
                severity: RECONCILE_SEVERITY.ERROR,
                message: `上下文清单 Hash 不匹配：${w.contextManifestId}`,
                details: { manifestId: w.contextManifestId, recorded: m.manifestHash, recomputed },
                autoRecoverable: false, requiresManualReview: true,
              });
            }
          }
        } catch (error) {
          manifestCheckFailed = true;
          checkFailures.push({ scope: 'getManifest', workId: w.workId, message: String(error?.message ?? error) });
        }
      } else if (w.status !== WORK_STATUS.DRAFT && w.status !== WORK_STATUS.CANCELLED) {
        findings.push({
          workId: w.workId, code: RECONCILE_FINDING.MANIFEST_MISSING,
          severity: RECONCILE_SEVERITY.ERROR,
          message: '工单已离开 draft 但没有上下文清单',
          autoRecoverable: false, requiresManualReview: true,
        });
      }

      // 4) Run 链接
      let activeRuns = 0;
      let unknownRuns = 0;
      if (runAvailable) {
        for (const link of runLinks) {
          let run;
          try {
            run = runStore.getRun(link.refId);
          } catch (error) {
            checkFailures.push({ scope: 'getRun', workId: w.workId, runId: link.refId, message: String(error?.message ?? error) });
            continue;
          }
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

          // 显式超时阈值（仅当调用方传入时判断）
          if (staleAfterMs !== null && !TERMINAL.has(run.status) && run.startedAt) {
            const started = Date.parse(run.startedAt);
            if (Number.isFinite(started) && now() - started > staleAfterMs) {
              findings.push({
                workId: w.workId, code: RECONCILE_FINDING.RUN_EXCEEDED_DEADLINE,
                severity: RECONCILE_SEVERITY.WARN,
                message: `Run ${link.refId} 已运行超过阈值 ${staleAfterMs}ms（状态 ${run.status}）`,
                details: { runId: link.refId, status: run.status, startedAt: run.startedAt, staleAfterMs },
                autoRecoverable: false, requiresManualReview: false,
              });
            }
          }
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
      }

      // 5) Artifact 链接
      if (artifactAvailable) {
        for (const link of artifactLinks) {
          let exists = false;
          try {
            exists = artifactLookup({ workId: w.workId, artifactId: link.refId }) === true;
          } catch (error) {
            checkFailures.push({ scope: 'artifactLookup', workId: w.workId, artifactId: link.refId, message: String(error?.message ?? error) });
            continue;
          }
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
      }

      // 6) Proposal 链接
      if (proposalAvailable) {
        for (const link of proposalLinks) {
          let proposal;
          try {
            proposal = knowledgeStore.getProposal(link.refId);
          } catch (error) {
            checkFailures.push({ scope: 'getProposal', workId: w.workId, proposalId: link.refId, message: String(error?.message ?? error) });
            continue;
          }
          if (!proposal) {
            findings.push({
              workId: w.workId, code: RECONCILE_FINDING.PROPOSAL_MISSING,
              severity: RECONCILE_SEVERITY.WARN,
              message: `工单引用的提案不存在：${link.refId}`,
              details: { proposalId: link.refId },
              autoRecoverable: false, requiresManualReview: true,
            });
          }
        }
      }

      // 7) 完成但无任何产出
      if (w.status === WORK_STATUS.COMPLETED && artifactLinks.length === 0 && proposalLinks.length === 0) {
        findings.push({
          workId: w.workId, code: RECONCILE_FINDING.MISSING_OUTPUT,
          severity: RECONCILE_SEVERITY.WARN,
          message: '工单已完成但没有 artifact 或 proposal 记录',
          autoRecoverable: false, requiresManualReview: true,
        });
      }
    }

    for (const failure of checkFailures) {
      findings.push({
        workId: failure.workId ?? null,
        code: RECONCILE_FINDING.CHECK_FAILED,
        severity: RECONCILE_SEVERITY.ERROR,
        message: `对账检查异常（${failure.scope}）：${failure.message}`,
        details: failure,
        autoRecoverable: false,
        requiresManualReview: true,
      });
    }

    // 8) 覆盖度汇总
    const checks = {
      workPackages: checkEntry(checkFailures.some((f) => f.scope === 'listLinks')
        ? CHECK_STATUS.FAILED : CHECK_STATUS.PERFORMED),
      contextManifest: checkEntry(
        manifestCheckFailed ? CHECK_STATUS.FAILED
          : (manifestLinkCount === 0 ? CHECK_STATUS.NOT_APPLICABLE : CHECK_STATUS.PERFORMED),
      ),
      runReferences: checkEntry(
        checkFailures.some((f) => f.scope === 'getRun') ? CHECK_STATUS.FAILED
          : (!runAvailable && runLinkCount > 0 ? CHECK_STATUS.UNAVAILABLE
            : (runLinkCount === 0 ? CHECK_STATUS.NOT_APPLICABLE : CHECK_STATUS.PERFORMED)),
      ),
      artifactReferences: checkEntry(
        checkFailures.some((f) => f.scope === 'artifactLookup') ? CHECK_STATUS.FAILED
          : (!artifactAvailable && artifactLinkCount > 0 ? CHECK_STATUS.UNAVAILABLE
            : (artifactLinkCount === 0 ? CHECK_STATUS.NOT_APPLICABLE : CHECK_STATUS.PERFORMED)),
      ),
      proposalReferences: checkEntry(
        checkFailures.some((f) => f.scope === 'getProposal') ? CHECK_STATUS.FAILED
          : (!proposalAvailable && proposalLinkCount > 0 ? CHECK_STATUS.UNAVAILABLE
            : (proposalLinkCount === 0 ? CHECK_STATUS.NOT_APPLICABLE : CHECK_STATUS.PERFORMED)),
      ),
    };

    const statuses = Object.values(checks).map((c) => c.status);
    let overall = RECONCILE_COVERAGE.COMPLETE;
    if (statuses.includes(CHECK_STATUS.FAILED)) overall = RECONCILE_COVERAGE.PARTIAL;
    if (statuses.includes(CHECK_STATUS.UNAVAILABLE)) overall = RECONCILE_COVERAGE.PARTIAL;
    if (checks.workPackages.status === CHECK_STATUS.FAILED) overall = RECONCILE_COVERAGE.UNAVAILABLE;

    const errors = findings.filter((f) => f.severity === RECONCILE_SEVERITY.ERROR);
    const verificationUnavailable = overall !== RECONCILE_COVERAGE.COMPLETE;

    return {
      scannedAt: new Date(now()).toISOString(),
      workCount: works.length,
      findingCount: findings.length,
      errorCount: errors.length,
      requiresManualReview: findings.filter((f) => f.requiresManualReview).length,
      findings,
      ok: errors.length === 0 && !verificationUnavailable,
      verificationUnavailable,
      coverage: { overall, checks },
    };
  }

  /**
   * 应用对账结果：**只记录事件**，不自动改工单状态。
   * 事件里必须记录实际完成的检查范围（coverage），不能只记「无错误」。
   */
  function reconcile({ actorRef = 'system' } = {}) {
    const report = scan();
    try {
      workStore.appendEvent({
        eventType: 'WorkReconciliationObserved',
        actorRef,
        occurredAt: new Date(now()).toISOString(),
        payload: {
          workCount: report.workCount,
          findingCount: report.findingCount,
          errorCount: report.errorCount,
          ok: report.ok,
          verificationUnavailable: report.verificationUnavailable,
          coverage: report.coverage,
          codes: [...new Set(report.findings.map((f) => f.code))],
          readyForReview: report.findings
            .filter((f) => f.code === RECONCILE_FINDING.READY_FOR_REVIEW)
            .map((f) => f.workId),
        },
      });
    } catch (error) {
      // 事件写入失败：不得声称对账已记录
      return {
        ...report,
        recorded: false,
        recordError: String(error?.message ?? error),
        readyForReview: report.findings
          .filter((f) => f.code === RECONCILE_FINDING.READY_FOR_REVIEW)
          .map((f) => f.workId),
      };
    }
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

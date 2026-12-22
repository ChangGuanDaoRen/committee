// Run Recovery Manager（POC-09）。
//
// 职责：系统启动或人工触发时，检查未完成 Run 与 Outbox，给出恢复决策。
//
// 核心原则：
//   **不能把不确定的 Run 自动重新执行。**
//
// 决策只有五种：
//   resume_monitoring    —— 已有 Worker/容器在跑，继续观察
//   mark_outcome_unknown —— 无法确认执行状态，标记不确定
//   retry_safe_dispatch  —— 明确从未派发成功，可安全重试
//   require_manual_review—— 需要人工判断
//   terminal_reconciled  —— 已收敛到终态
//
// 判定依据必须来自可验证的事实（Outbox 状态、Run 事件、Worker/容器探测），
// 不能靠「看起来应该」。

import { RuntimeError, RUNTIME_ERROR } from './contracts.mjs';

/** 恢复决策。 */
export const RECOVERY_DECISION = Object.freeze({
  RESUME_MONITORING: 'resume_monitoring',
  MARK_OUTCOME_UNKNOWN: 'mark_outcome_unknown',
  RETRY_SAFE_DISPATCH: 'retry_safe_dispatch',
  REQUIRE_MANUAL_REVIEW: 'require_manual_review',
  TERMINAL_RECONCILED: 'terminal_reconciled',
});

const TERMINAL_RUN_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'outcome_unknown',
]);

const TERMINAL_OUTBOX_STATES = new Set(['acknowledged', 'blocked', 'dead_letter']);

/**
 * 创建 Run Recovery Manager。
 *
 * @param {object} options
 * @param {object} options.runStore
 * @param {function} [options.probeWorker] 探测 Worker/容器是否存活
 *        `async ({ runId, containerId, workerPid }) => ({ alive: boolean, evidence })`
 * @param {function} [options.now]
 */
export function createRunRecoveryManager({
  runStore, probeWorker = null, now = () => Date.now(),
} = {}) {
  if (!runStore || typeof runStore.listOutbox !== 'function') {
    throw new RuntimeError('Recovery 需要 runStore', { code: RUNTIME_ERROR.INVALID_INPUT });
  }

  /**
   * 分析单个 Run 的恢复决策。
   *
   * 判定顺序（从严到宽）：
   *   1. Run 已终态 → terminal_reconciled（只把 Outbox 收尾）
   *   2. Outbox outcome_unknown → 保持 unknown，人工
   *   3. Outbox blocked / dead_letter → 人工
   *   4. Outbox pending 且 Run 从未派发过 → retry_safe_dispatch
   *   5. Outbox claimed 但 Lease 过期 → 必须先探测 Worker
   *   6. Outbox dispatching / delivered → 探测 Worker
   */
  async function analyzeRun({ runId }) {
    const run = runStore.getRun(runId);
    if (!run) {
      return {
        runId,
        decision: RECOVERY_DECISION.REQUIRE_MANUAL_REVIEW,
        reason: 'Run 不存在于投影',
        evidence: {},
      };
    }

    const outboxRows = runStore.listOutbox().filter((o) => o.runId === runId);
    const outbox = outboxRows.length > 0
      // 同一 Run 理论上只有一条派发命令；若有多条取最新
      ? outboxRows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]
      : null;

    const events = typeof runStore.listRunEvents === 'function'
      ? runStore.listRunEvents(runId) : [];

    const evidence = {
      runStatus: run.status,
      outboxState: outbox?.state ?? null,
      outboxAttempts: outbox?.attempts ?? null,
      outboxLeaseUntilMs: outbox?.leaseUntilMs ?? null,
      outboxContainerId: outbox?.containerId ?? null,
      outboxWorkerPid: outbox?.workerPid ?? null,
      eventTypes: events.map((e) => e.eventType),
      hasDispatchStarted: events.some((e) => e.eventType === 'RunDispatchStarted'),
      hasAccepted: events.some((e) => e.eventType === 'RunAccepted'),
      hasOutcomeUnknown: events.some((e) => e.eventType === 'RunOutcomeUnknown'),
      now: now(),
    };

    // ---- 1) Run 已终态 ----
    if (TERMINAL_RUN_STATUSES.has(run.status)) {
      return {
        runId,
        decision: RECOVERY_DECISION.TERMINAL_RECONCILED,
        reason: `Run 已到终态：${run.status}`,
        evidence,
        // 收尾动作：Outbox 若还没 acknowledged 就补上
        finalizeOutbox: outbox && !TERMINAL_OUTBOX_STATES.has(outbox.state)
          ? { commandId: outbox.commandId, state: 'acknowledged' }
          : null,
      };
    }

    // ---- 2) 已有 outcome_unknown 事件：不得自动改判 ----
    if (evidence.hasOutcomeUnknown || outbox?.state === 'outcome_unknown') {
      return {
        runId,
        decision: RECOVERY_DECISION.MARK_OUTCOME_UNKNOWN,
        reason: '已有 outcome_unknown 记录，禁止自动重试或改判',
        evidence,
        finalizeOutbox: null,
      };
    }

    // ---- 3) blocked / dead_letter ----
    if (outbox && (outbox.state === 'blocked' || outbox.state === 'dead_letter')) {
      return {
        runId,
        decision: RECOVERY_DECISION.REQUIRE_MANUAL_REVIEW,
        reason: `Outbox 状态 ${outbox.state}，需人工判断`,
        evidence,
        finalizeOutbox: null,
      };
    }

    // ---- 4) 从未派发成功 → 可安全重试 ----
    // 条件：Outbox pending（或不存在但 Run 已 requested），且没有任何派发证据
    const neverDispatched = !evidence.hasDispatchStarted && !evidence.hasAccepted
      && (outbox === null || outbox.state === 'pending' || outbox.state === 'retryable');
    if (neverDispatched) {
      return {
        runId,
        decision: RECOVERY_DECISION.RETRY_SAFE_DISPATCH,
        reason: '无任何派发证据，可安全重新派发',
        evidence,
        finalizeOutbox: outbox === null
          ? { createPending: true }
          : { commandId: outbox.commandId, state: 'retryable' },
      };
    }

    // ---- 5) 已派发过：必须探测 Worker/容器 ----
    const leaseExpired = outbox?.state === 'claimed'
      && outbox.leaseUntilMs !== null
      && outbox.leaseUntilMs !== undefined
      && Number(outbox.leaseUntilMs) < now();

    if (probeWorker === null) {
      // 没有探测能力：不能猜，只能要求人工
      return {
        runId,
        decision: evidence.hasAccepted
          ? RECOVERY_DECISION.RESUME_MONITORING
          : RECOVERY_DECISION.REQUIRE_MANUAL_REVIEW,
        reason: evidence.hasAccepted
          ? '已确认接受，但无 Worker 探测能力；继续观察'
          : '已发起派发但未确认，且无 Worker 探测能力；需人工核实',
        evidence,
        finalizeOutbox: null,
        leaseExpired,
      };
    }

    let probe;
    try {
      probe = await probeWorker({
        runId,
        containerId: outbox?.containerId ?? null,
        workerPid: outbox?.workerPid ?? null,
        outboxState: outbox?.state ?? null,
      });
    } catch (error) {
      probe = { alive: null, evidence: `探测失败：${error?.message ?? error}` };
    }

    evidence.probe = probe;

    if (probe?.alive === true) {
      // Worker 还活着：继续观察，不重复派发
      return {
        runId,
        decision: RECOVERY_DECISION.RESUME_MONITORING,
        reason: 'Worker/容器仍存活，继续观察，不重复派发',
        evidence,
        finalizeOutbox: null,
        leaseExpired,
      };
    }

    if (probe?.alive === false) {
      // Worker 已不在：
      // - 如果之前确认过 accepted，说明执行确实发生过，但终态未落库 → 不确定
      // - 如果没确认过，也可能已经产生副作用 → 同样不确定
      // 两种情况都不能自动重试
      return {
        runId,
        decision: RECOVERY_DECISION.MARK_OUTCOME_UNKNOWN,
        reason: 'Worker/容器已不存在，执行结果无法确认（不自动重试）',
        evidence,
        finalizeOutbox: outbox
          ? { commandId: outbox.commandId, state: 'outcome_unknown' }
          : null,
        leaseExpired,
      };
    }

    // 探测结果本身不确定
    return {
      runId,
      decision: RECOVERY_DECISION.REQUIRE_MANUAL_REVIEW,
      reason: 'Worker/容器存活状态无法确认',
      evidence,
      finalizeOutbox: null,
      leaseExpired,
    };
  }

  /**
   * 扫描全部未完成 Run，输出恢复计划。
   *
   * @param {object} [options]
   * @param {boolean} [options.apply=false] 是否执行可安全执行的动作
   */
  async function scanAndPlan({ apply = false, limit = 200 } = {}) {
    const runs = typeof runStore.listRuns === 'function'
      ? runStore.listRuns({ limit })
      : [];
    const active = runs.filter((r) => !TERMINAL_RUN_STATUSES.has(r.status));

    const decisions = [];
    for (const run of active) {
      // eslint-disable-next-line no-await-in-loop
      decisions.push(await analyzeRun({ runId: run.runId ?? run.run_id }));
    }

    // Outbox 里没有对应 Run 的孤儿命令
    const allOutbox = runStore.listOutbox();
    const runIds = new Set(runs.map((r) => r.runId ?? r.run_id));
    const orphans = allOutbox.filter((o) => !runIds.has(o.runId));

    const applied = [];
    if (apply) {
      for (const d of decisions) {
        if (d.decision === RECOVERY_DECISION.TERMINAL_RECONCILED && d.finalizeOutbox?.commandId) {
          runStore.updateOutboxDispatch(d.finalizeOutbox.commandId, {
            state: d.finalizeOutbox.state,
          });
          applied.push({ runId: d.runId, action: 'outbox_acknowledged' });
          continue;
        }
        if (d.decision === RECOVERY_DECISION.RETRY_SAFE_DISPATCH && d.finalizeOutbox) {
          if (d.finalizeOutbox.commandId) {
            runStore.updateOutboxDispatch(d.finalizeOutbox.commandId, { state: 'retryable' });
            applied.push({ runId: d.runId, action: 'marked_retryable' });
          }
          continue;
        }
        if (d.decision === RECOVERY_DECISION.MARK_OUTCOME_UNKNOWN && d.finalizeOutbox?.commandId) {
          // 只在 Run 还没有 outcome_unknown 事件时补写，避免重复
          if (!d.evidence.hasOutcomeUnknown) {
            runStore.appendEvents([{
              runId: d.runId,
              eventType: 'RunOutcomeUnknown',
              adapterId: d.evidence.adapterId ?? null,
              payload: {
                errorCode: 'RECOVERY_OUTCOME_UNKNOWN',
                detail: d.reason,
              },
            }]);
          }
          runStore.updateOutboxDispatch(d.finalizeOutbox.commandId, {
            state: 'outcome_unknown',
          });
          applied.push({ runId: d.runId, action: 'marked_outcome_unknown' });
        }
      }
    }

    return {
      scannedAt: new Date(now()).toISOString(),
      activeRunCount: active.length,
      decisions,
      orphans: orphans.map((o) => ({
        commandId: o.commandId,
        runId: o.runId,
        state: o.state,
      })),
      applied,
      summary: {
        resume_monitoring: decisions.filter(
          (d) => d.decision === RECOVERY_DECISION.RESUME_MONITORING,
        ).length,
        mark_outcome_unknown: decisions.filter(
          (d) => d.decision === RECOVERY_DECISION.MARK_OUTCOME_UNKNOWN,
        ).length,
        retry_safe_dispatch: decisions.filter(
          (d) => d.decision === RECOVERY_DECISION.RETRY_SAFE_DISPATCH,
        ).length,
        require_manual_review: decisions.filter(
          (d) => d.decision === RECOVERY_DECISION.REQUIRE_MANUAL_REVIEW,
        ).length,
        terminal_reconciled: decisions.filter(
          (d) => d.decision === RECOVERY_DECISION.TERMINAL_RECONCILED,
        ).length,
      },
    };
  }

  return Object.freeze({
    analyzeRun,
    scanAndPlan,
    /** 只读：过期 Lease 列表。 */
    expiredLeases: () => runStore.listExpiredLeases({ atMs: now() }),
  });
}

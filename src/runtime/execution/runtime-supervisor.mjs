// Runtime Supervisor（POC-12.3）：持久化异步执行。
//
// 生命周期：
//   requestRun  → 原子 RunRequested + Outbox，立即返回 requested
//   dispatchRun → Adapter 启动到 Accepted，立即返回 accepted
//   watchRun    → 读取持久化 observation（不是内存 Promise）
//   waitForRun  → 有界等待真实终态
//   cancelRun   → Parent 取消并等待确认
//   inspectRun  → Run + observation 合并视图
//   reconcileRun→ 真实对账：不自动重新派发 Dispatching/Accepted
import { RuntimeError } from '../contracts.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown', 'blocked']);

export function createRuntimeSupervisor({ runtimeService, runStore, now = () => Date.now() } = {}) {
  if (!runtimeService || !runStore) throw new Error('RuntimeSupervisor 需要 runtimeService 与 runStore');

  async function requestRun(params) { return runtimeService.requestRun(params); }

  async function dispatchRun({ runId, actorContext = null } = {}) {
    if (!runId) {
      const requested = await runtimeService.requestRun(arguments[0] ?? {});
      if (requested.replay) return requested;
      runId = requested.runId;
    }
    return runtimeService.dispatchRun({ runId });
  }

  async function watchRun({ runId } = {}) {
    const run = runStore.getRun(runId);
    if (!run) return null;
    return { run, observation: runStore.getObservation(runId) };
  }

  async function waitForRun({ runId, timeoutMs = 120000 } = {}) {
    return runtimeService.waitForRun({ runId, timeoutMs });
  }

  async function cancelRun({ runId, actorContext = null, reason = null } = {}) {
    return runtimeService.cancelRun({ actorContext, runId, reason });
  }

  async function inspectRun({ runId } = {}) {
    return runtimeService.inspectRunDetailed({ runId });
  }

  /**
   * 真实对账：扫描持久化 Run/Observation，按不可证明副作用的原则处理。
   * 不自动重新派发任何已 DispatchStarted 的 Run。
   */
  async function reconcileRun({ now: at = null } = {}) {
    const scannedAt = at ?? now();
    const runs = runStore.listRuns();
    const actions = [];
    for (const run of runs) {
      if (TERMINAL.has(run.status)) continue;
      const obs = runStore.getObservation(run.runId);
      if (!obs) {
        actions.push({ runId: run.runId, action: 'missing_observation', previousStatus: run.status, safeToRedispatch: false });
        continue;
      }
      if (obs.dispatchState === 'pending' || obs.dispatchState === 'requested') {
        actions.push({ runId: run.runId, action: 'pending_dispatch_recoverable', previousStatus: run.status, safeToRedispatch: true });
        continue;
      }
      if (obs.dispatchState === 'dispatching' || obs.dispatchState === 'dispatch_started') {
        runStore.appendEvent({ runId: run.runId, eventType: 'RunOutcomeUnknown', adapterId: run.adapterId,
          payload: { errorCode: 'RECONCILE_DISPATCH_UNKNOWN' }, idempotencyKey: `reconcile:dispatch:${run.runId}` });
        runStore.upsertObservation(run.runId, { phase: 'outcome_unknown', dispatchState: 'outcome_unknown', outcomeUnknown: true, terminationState: 'termination_unknown', lastObservedAt: new Date(scannedAt).toISOString() });
        actions.push({ runId: run.runId, action: 'quarantine_unknown', previousStatus: run.status, safeToRedispatch: false });
        continue;
      }
      if (['accepted', 'observing', 'running', 'waiting', 'cancelling'].includes(obs.dispatchState) || ['accepted', 'running', 'waiting', 'cancelling'].includes(run.status)) {
        const statusInfo = await runtimeService.inspectRunDetailed({ runId: run.runId });
        const observable = statusInfo?.observation?.worker?.workerPid ?? null;
        if (!observable) {
          runStore.appendEvent({ runId: run.runId, eventType: 'RunOutcomeUnknown', adapterId: run.adapterId,
            payload: { errorCode: 'RECONCILE_WORKER_UNOBSERVABLE' }, idempotencyKey: `reconcile:worker:${run.runId}` });
          runStore.upsertObservation(run.runId, { phase: 'outcome_unknown', dispatchState: 'outcome_unknown', outcomeUnknown: true, terminationState: 'termination_unknown', lastObservedAt: new Date(scannedAt).toISOString() });
          actions.push({ runId: run.runId, action: 'quarantine_unknown', previousStatus: run.status, safeToRedispatch: false });
        } else {
          actions.push({ runId: run.runId, action: 'observe_existing', previousStatus: run.status, safeToRedispatch: false });
        }
        continue;
      }
      actions.push({ runId: run.runId, action: 'manual_review', previousStatus: run.status, safeToRedispatch: false });
    }
    return { scanned: runs.length, actions, policy: 'no_auto_redispatch_of_dispatching_runs', reconciledAt: new Date(scannedAt).toISOString() };
  }

  return Object.freeze({ requestRun, dispatchRun, watchRun, waitForRun, cancelRun, inspectRun, reconcileRun, TERMINAL });
}

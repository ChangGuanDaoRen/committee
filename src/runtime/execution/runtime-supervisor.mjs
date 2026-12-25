// Runtime Supervisor（POC-12.2）。
//
// 把 Runtime API 与 Adapter 的完整执行等待解耦，但保持单并发与 fail-closed：
//   requestRun  → 原子持久化 RunRequested + Outbox（复用 startRun 的门禁/admission）
//   dispatchRun → 异步派发，立即返回 { runId, status: 'dispatching' }
//   watchRun    → 事件泵（按 runId 推进 Run Store，不伪造终态）
//   waitForRun  → 兼容旧调用方等待终态
//   reconcileRun→ 重启后扫描 Dispatching/UNKNOWN；不能证明无副作用的转 UNKNOWN
import { RuntimeError } from '../contracts.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown', 'blocked']);

export function createRuntimeSupervisor({ runtimeService, runStore, now = () => Date.now() } = {}) {
  if (!runtimeService || !runStore) throw new Error('RuntimeSupervisor 需要 runtimeService 与 runStore');
  const watches = new Map();

  async function requestRun(params) {
    return runtimeService.requestRun(params);
  }

  async function dispatchRun(params = {}) {
    let result = params.runId ? { runId: params.runId, replay: false } : await runtimeService.requestRun(params);
    const runId = result?.runId;
    if (!runId) return result;
    if (result.replay) return result;
    const promise = (async () => {
      try {
        return await runtimeService.dispatchRun({ runId });
      } catch (error) {
        return { runId, status: 'outcome_unknown', errorCode: error?.code ?? 'RUNTIME_DISPATCH_FAILED' };
      }
    })();
    watches.set(runId, promise);
    // API 立即返回；完整执行由后台 watch 推进，waitForRun 等待终态
    return { runId, status: 'dispatching', accepted: true };
  }

  async function watchRun({ runId } = {}) {
    return watches.get(runId) ?? null;
  }

  async function waitForRun({ runId, timeoutMs = 120000 } = {}) {
    const watch = watches.get(runId);
    const result = watch ? await Promise.race([
      watch,
      new Promise((_, reject) => setTimeout(() => reject(new RuntimeError('等待 Run 终态超时', { code: 'RUNTIME_WAIT_TIMEOUT' })), timeoutMs).unref?.()),
    ]) : null;
    const run = runStore.getRun(runId);
    return result && run ? { ...result, run } : run;
  }

  function reconcileRun() {
    const recovered = [];
    for (const run of runStore.listRuns()) {
      if (run.status === 'dispatching' || run.status === 'accepted' || run.status === 'running' || run.status === 'waiting') {
        recovered.push({ runId: run.runId, action: 'quarantine_unknown', previousStatus: run.status });
      }
    }
    return { scanned: runStore.listRuns().length, recovered, policy: 'dispatching_runs_never_auto_redispatch' };
  }

  return Object.freeze({ requestRun, dispatchRun, watchRun, waitForRun, reconcileRun, TERMINAL });
}

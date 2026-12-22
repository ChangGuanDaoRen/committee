// Runtime Dispatcher（POC-09）。
//
// 职责：把 Outbox 里已持久化的命令真正派发出去。
//
// 核心约束：
//   1. 只处理已持久化的 Outbox（不直接调 adapter.startRun）
//   2. 原子认领（条件 UPDATE + changes 检查），并发下只有一方成功
//   3. Lease 过期**不等于**可以安全重复执行
//   4. 派发结果不确定 → outcome_unknown，禁止自动重试
//   5. 每次状态变化都写 Run 事件（历史不可覆盖）
//
// 为什么 Lease 过期不能直接重试：
//   如果 Worker 已经启动并调用了模型/工具，重复派发会产生第二次副作用。
//   因此过期 Lease 只标记为「需要检查」，由 RunRecoveryManager 先探测
//   Worker/容器实际状态，再决定是 resume_monitoring 还是 outcome_unknown。

import { RuntimeError, RUNTIME_ERROR } from './contracts.mjs';

/** Dispatcher 错误码。 */
export const DISPATCH_ERROR = Object.freeze({
  NOT_CLAIMED: 'DISPATCH_NOT_CLAIMED',
  LEASE_LOST: 'DISPATCH_LEASE_LOST',
  ADAPTER_MISSING: 'DISPATCH_ADAPTER_MISSING',
  UNCERTAIN: 'DISPATCH_UNCERTAIN',
});

/**
 * 创建 Dispatcher。
 *
 * @param {object} options
 * @param {object} options.runStore
 * @param {object} options.registry Adapter Registry
 * @param {function} [options.now]
 * @param {string} [options.instanceId]
 * @param {number} [options.defaultLeaseMs]
 */
export function createDispatcher({
  runStore,
  registry,
  now = () => Date.now(),
  instanceId = `disp-${process.pid}`,
  defaultLeaseMs = 120000,
  proofs = null,
} = {}) {
  if (!runStore || typeof runStore.claimNextOutbox !== 'function') {
    throw new RuntimeError('Dispatcher 需要带 Outbox 能力的 runStore', {
      code: RUNTIME_ERROR.INVALID_INPUT,
    });
  }

  /** 一次派发的统计。 */
  function emptyStats() {
    return {
      scanned: 0, claimed: 0, dispatched: 0, acknowledged: 0,
      blocked: 0, uncertain: 0, skipped: 0, errors: [],
    };
  }

  /**
   * 认领并派发一条命令。
   *
   * @returns {object} 派发结果
   */
  async function dispatchOne({ leaseMs = defaultLeaseMs } = {}) {
    const claimed = runStore.claimNextOutbox({ leaseMs, claimedBy: instanceId });
    if (!claimed) return { dispatched: false, reason: 'no_pending_command' };

    const { commandId, runId, adapterId } = claimed;

    // ---- 解析 Adapter ----
    const entry = typeof registry.get === 'function' ? registry.get(adapterId) : null;
    if (!entry || entry.enabled === false) {
      runStore.updateOutboxDispatch(commandId, {
        state: 'blocked',
        error: `Adapter 不可用：${adapterId}`,
      });
      appendRunEventSafe({
        runId,
        eventType: 'RunFailed',
        adapterId,
        payload: { errorCode: 'DISPATCH_ADAPTER_MISSING', detail: `Adapter ${adapterId} 未注册或已禁用` },
      });
      return { dispatched: false, commandId, reason: DISPATCH_ERROR.ADAPTER_MISSING };
    }

    // ---- 标记 dispatching ----
    runStore.updateOutboxDispatch(commandId, {
      state: 'dispatching',
      dispatchedAt: new Date(now()).toISOString(),
      error: null,
    });
    appendRunEventSafe({
      runId,
      eventType: 'RunDispatchStarted',
      adapterId,
      payload: { commandId, dispatcher: instanceId },
    });

    // ---- 真正派发 ----
    const payload = claimed.payload ?? {};
    let startResult;
    try {
      // 复用 Runtime Service 的 invocationContext（由 payload 重建）
      startResult = await entry.adapter.startRun({
        runId,
        text: payload.text ?? '',
        invocationContext: payload.invocationContext ?? null,
        proof: proofs ? proofs.issue(runId).proof : null,
        metadata: { commandId, dispatcher: instanceId },
      });
    } catch (error) {
      // 派发抛错：无法确定是否已产生副作用 → outcome_unknown
      runStore.updateOutboxDispatch(commandId, {
        state: 'outcome_unknown',
        error: String(error?.message ?? error).slice(0, 200),
      });
      appendRunEventSafe({
        runId,
        eventType: 'RunOutcomeUnknown',
        adapterId,
        payload: {
          errorCode: 'DISPATCH_UNCERTAIN',
          detail: String(error?.message ?? error).slice(0, 200),
          commandId,
        },
      });
      return {
        dispatched: false, commandId, reason: DISPATCH_ERROR.UNCERTAIN,
        error: String(error?.message ?? error),
      };
    }

    // ---- 派发成功：记录确认 ----
    runStore.updateOutboxDispatch(commandId, {
      state: 'delivered',
      acknowledgedAt: new Date(now()).toISOString(),
      containerId: startResult?.containerId ?? undefined,
      workerPid: startResult?.workerPid != null ? String(startResult.workerPid) : undefined,
    });
    appendRunEventSafe({
      runId,
      eventType: 'RunAccepted',
      adapterId,
      externalRunId: startResult?.externalRunId ?? null,
      payload: {
        commandId,
        externalRunId: startResult?.externalRunId ?? null,
        externalSessionId: startResult?.externalSessionId ?? null,
        containerId: startResult?.containerId ?? null,
        runtimeIdentity: entry.identity ?? null,
      },
    });

    return {
      dispatched: true,
      commandId,
      runId,
      externalRunId: startResult?.externalRunId ?? null,
      containerId: startResult?.containerId ?? null,
    };
  }

  /** 安全写事件：失败不抛出（避免派发已成功却因写事件失败而中断）。 */
  function appendRunEventSafe(input) {
    try {
      runStore.appendEvents([input]);
    } catch { /* 事件写失败不阻断派发流程；由 Recovery 兜底 */ }
  }

  /**
   * 处理一批待派发命令。
   *
   * @param {object} [options]
   * @param {number} [options.maxCount=10]
   */
  async function dispatchBatch({ maxCount = 10, leaseMs = defaultLeaseMs } = {}) {
    const stats = emptyStats();
    for (let i = 0; i < maxCount; i += 1) {
      stats.scanned += 1;
      const result = await dispatchOne({ leaseMs });
      if (result.dispatched) {
        stats.claimed += 1;
        stats.dispatched += 1;
      } else if (result.reason === 'no_pending_command') {
        stats.skipped += 1;
        break;
      } else if (result.reason === DISPATCH_ERROR.UNCERTAIN) {
        stats.claimed += 1;
        stats.uncertain += 1;
      } else if (result.reason === DISPATCH_ERROR.ADAPTER_MISSING) {
        stats.claimed += 1;
        stats.blocked += 1;
      } else {
        stats.errors.push(result);
      }
    }
    return stats;
  }

  /**
   * 把已到终态的 Run 对应的 Outbox 标记 acknowledged。
   *
   * 只处理「Run 已终态」的情况；不做任何猜测。
   */
  function reconcileAcknowledged() {
    const delivered = runStore.listOutbox({ state: 'delivered' });
    let acknowledged = 0;
    for (const cmd of delivered) {
      const run = runStore.getRun(cmd.runId);
      if (!run) continue;
      if (isTerminalStatus(run.status)) {
        runStore.updateOutboxDispatch(cmd.commandId, { state: 'acknowledged' });
        acknowledged += 1;
      }
    }
    return { acknowledged };
  }

  return Object.freeze({
    instanceId,
    dispatchOne,
    dispatchBatch,
    reconcileAcknowledged,
    /** 只读：当前可派发命令数。 */
    pendingCount: () => runStore.listOutbox({ state: 'pending' }).length,
    /** 只读：当前认领中命令数。 */
    claimedCount: () => runStore.listOutbox({ state: 'claimed' }).length,
  });
}

const TERMINAL_RUN_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'outcome_unknown',
]);

export function isTerminalStatus(status) {
  return TERMINAL_RUN_STATUSES.has(status);
}

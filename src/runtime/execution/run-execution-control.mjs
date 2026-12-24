// 每 Run 的唯一执行控制对象（POC-12.2）。
//
// 取消由 Parent 判定：Worker 的 confirmed/drained 只是辅助证据。Parent 必须
// 同时确认没有新请求、活跃 Model/Tool 请求已排空或转 UNKNOWN、进程树已终止，
// 才允许 cancelled。清理操作按 Run 幂等串行。
export const EXECUTION_STATES = Object.freeze([
  'created', 'preparing', 'starting', 'running', 'waiting', 'cancelling',
  'completed', 'failed', 'cancelled', 'outcome_unknown', 'termination_unknown',
]);

export const CANCELLATION_STATES = Object.freeze([
  'none', 'cancellation_requested', 'worker_acknowledged', 'host_requests_draining',
  'host_requests_drained', 'process_tree_terminating', 'process_tree_terminated',
  'cancellation_confirmed', 'cancellation_unknown',
]);

export class RunExecutionControl {
  constructor({ runId, sandboxId = null, deadlineAt = null, now = () => Date.now() } = {}) {
    if (typeof runId !== 'string' || runId === '') throw new Error('RunExecutionControl 需要 runId');
    this.runId = runId;
    this.sandboxId = sandboxId;
    this.deadlineAt = deadlineAt;
    this.now = now;
    this.state = 'created';
    this.bridge = null;
    this.launcherProcess = null;
    this.workerPid = null;
    this.appContainerSid = null;
    this.controller = new AbortController();
    this.activeModelRequests = new Map();
    this.activeToolRequests = new Map();
    this.cancelRequest = null;
    this.cancellationState = 'none';
    this.cleanup = null;
    this.termination = null;
    this.startedAt = null;
    this.finishedAt = null;
    this.cancelPromise = null;
    this.terminationPromise = null;
    this.cleanupPromise = null;
  }

  get signal() { return this.controller.signal; }
  get cancelled() { return this.controller.signal.aborted; }

  assertNotExpired() {
    if (this.deadlineAt && this.now() > this.deadlineAt) {
      const error = new Error('Run 超过绝对 Deadline');
      error.code = 'RUN_DEADLINE_EXCEEDED';
      throw error;
    }
  }

  trackModel(requestId) {
    const entry = { requestId, startedAt: this.now() };
    this.activeModelRequests.set(requestId, entry);
    return () => this.activeModelRequests.delete(requestId);
  }

  /** 新 Tool 请求：独立 AbortController；cancellable=false 用于可能已产生副作用的工具。 */
  beginToolRequest(requestId, { cancellable = true } = {}) {
    if (this.cancellationState !== 'none' && this.cancellationState !== 'cancellation_requested') {
      throw Object.assign(new Error('Run 正在取消，拒绝新 Tool Request'), { code: 'RUN_CANCELLING' });
    }
    if (this.controller.signal.aborted) {
      throw Object.assign(new Error('Run 已取消，拒绝新 Tool Request'), { code: 'RUN_CANCELLED' });
    }
    const toolController = new AbortController();
    const onRunAbort = () => { if (cancellable) toolController.abort(new Error('RUN_CANCELLED')); };
    this.controller.signal.addEventListener('abort', onRunAbort, { once: true });
    const entry = { requestId, startedAt: this.now(), cancellable, toolController, settled: false };
    this.activeToolRequests.set(requestId, entry);
    const done = (outcome = 'completed') => {
      if (entry.settled) return;
      entry.settled = true;
      entry.outcome = outcome;
      this.activeToolRequests.delete(requestId);
      this.controller.signal.removeEventListener?.('abort', onRunAbort);
    };
    done.signal = toolController.signal;
    done.cancellable = cancellable;
    done.entry = entry;
    return done;
  }

  /** 兼容旧调用：返回 done 函数。 */
  trackTool(requestId) { return this.beginToolRequest(requestId); }

  requestCancel(reason = 'user') {
    if (this.cancelRequest) return this.cancelRequest;
    this.cancelRequest = {
      reason, requestedAt: this.now(), hostModelRequestsAtRequest: [...this.activeModelRequests.keys()],
      hostToolRequestsAtRequest: [...this.activeToolRequests.keys()],
    };
    this.cancellationState = 'cancellation_requested';
    this.state = 'cancelling';
    if (!this.controller.signal.aborted) this.controller.abort(new Error(reason));
    return this.cancelRequest;
  }

  markWorkerAcknowledged(payload = {}) {
    if (this.cancellationState === 'cancellation_requested') this.cancellationState = 'worker_acknowledged';
    this.workerCancelEvidence = payload;
  }

  setCancellationState(state) {
    if (!CANCELLATION_STATES.includes(state)) throw new Error(`未知取消状态：${state}`);
    this.cancellationState = state;
  }

  /** 等待 Parent 活跃 Model/Tool 请求排空；超时返回 false，不伪造 drained。 */
  async drainHostRequests(timeoutMs = 5000) {
    this.setCancellationState('host_requests_draining');
    const deadline = this.now() + timeoutMs;
    while (this.activeModelRequests.size > 0 || [...this.activeToolRequests.values()].some((t) => t.cancellable)) {
      if (this.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 25));
    }
    this.setCancellationState('host_requests_drained');
    return true;
  }

  markTerminal(state) {
    this.state = state;
    this.finishedAt = this.now();
  }

  snapshot() {
    return Object.freeze({
      runId: this.runId, sandboxId: this.sandboxId, state: this.state,
      workerPid: this.workerPid, appContainerSid: this.appContainerSid,
      cancellationState: this.cancellationState, cancelRequest: this.cancelRequest,
      activeModelRequests: [...this.activeModelRequests.keys()],
      activeToolRequests: [...this.activeToolRequests.entries()].map(([id, t]) => ({ requestId: id, cancellable: t.cancellable })),
      cleanup: this.cleanup, termination: this.termination,
      deadlineAt: this.deadlineAt ? new Date(this.deadlineAt).toISOString() : null,
      remainingMs: this.deadlineAt ? Math.max(0, this.deadlineAt - this.now()) : null,
    });
  }
}

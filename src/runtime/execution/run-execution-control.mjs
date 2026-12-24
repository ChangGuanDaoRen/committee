// 每个 Run 的唯一执行控制对象（POC-12.1）。
//
// 资源所有权：
//   - Sandbox Provider 持有 Launcher 进程；
//   - Bridge 只持有该 Launcher 的 stdio（existingChild），不再另起进程；
//   - Control 持有 Run 级 AbortController、活跃请求集合、deadline 和清理状态。
//
// 取消/超时不再等于「发出 kill 后报告成功」：必须等待进程退出、PID 消失、
// Job/Workspace 释放；无法确认时保留 terminationUnknown。
export const EXECUTION_STATES = Object.freeze([
  'created', 'preparing', 'starting', 'running', 'waiting', 'cancelling',
  'completed', 'failed', 'cancelled', 'outcome_unknown', 'termination_unknown',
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
    this.cleanup = null;
    this.termination = null;
    this.startedAt = null;
    this.finishedAt = null;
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

  trackTool(requestId) {
    const entry = { requestId, startedAt: this.now(), cancellable: true };
    this.activeToolRequests.set(requestId, entry);
    return (outcome = 'completed') => { entry.outcome = outcome; this.activeToolRequests.delete(requestId); };
  }

  requestCancel(reason = 'user') {
    this.cancelRequest = { reason, requestedAt: this.now() };
    this.state = 'cancelling';
    if (!this.controller.signal.aborted) this.controller.abort(new Error(reason));
  }

  markTerminal(state) {
    this.state = state;
    this.finishedAt = this.now();
  }

  snapshot() {
    return Object.freeze({
      runId: this.runId, sandboxId: this.sandboxId, state: this.state,
      workerPid: this.workerPid, appContainerSid: this.appContainerSid,
      activeModelRequests: [...this.activeModelRequests.keys()],
      activeToolRequests: [...this.activeToolRequests.keys()],
      cancelRequest: this.cancelRequest, cleanup: this.cleanup, termination: this.termination,
      deadlineAt: this.deadlineAt ? new Date(this.deadlineAt).toISOString() : null,
      remainingMs: this.deadlineAt ? Math.max(0, this.deadlineAt - this.now()) : null,
    });
  }
}

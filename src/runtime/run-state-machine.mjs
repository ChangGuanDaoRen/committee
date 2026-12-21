// Run 状态机（POC-04）。
//
// 为什么要有显式状态机：进程退出、超时、连接断开都不能自动等价于 failed 或 cancelled。
// 把「未知」当成失败，会掩盖可能已经发生的副作用；当成成功，会伪造结果。
// 所以状态转换必须显式声明，并且 outcome_unknown 是一等状态。

import { RunStoreError, RUN_ERROR } from './run-store.mjs';

export const RUN_STATUSES = Object.freeze([
  'requested',
  'queued',
  'dispatching',
  'accepted',
  'running',
  'waiting',
  'resuming',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'outcome_unknown',
  'blocked',
]);

/** 终态：不再接受普通推进。 */
export const TERMINAL_STATUSES = Object.freeze([
  'completed', 'failed', 'cancelled', 'outcome_unknown', 'blocked',
]);

/**
 * 允许的转换。key 是当前状态，value 是可达状态集合。
 *
 * 刻意不包含的转换：
 *   requested → running      （必须先 accepted）
 *   running  → failed        （运行中断连应走 outcome_unknown，需核实）
 *   cancelling → cancelled   （必须收到 CancelConfirmed）
 *   *        → completed     （只能从 running/waiting 正常结束）
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  requested: ['queued', 'dispatching', 'failed', 'blocked', 'cancelled'],
  queued: ['dispatching', 'cancelling', 'failed', 'blocked'],
  dispatching: ['accepted', 'failed', 'outcome_unknown', 'blocked', 'cancelling'],
  accepted: ['running', 'cancelling', 'failed', 'outcome_unknown'],
  running: ['waiting', 'completed', 'cancelling', 'outcome_unknown'],
  waiting: ['running', 'resuming', 'completed', 'cancelling', 'failed', 'outcome_unknown'],
  resuming: ['running', 'failed', 'outcome_unknown'],
  cancelling: ['cancelled', 'outcome_unknown', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  outcome_unknown: ['completed', 'failed', 'cancelled'], // 只能经 reconciliation
  blocked: [],
});

export function canTransition(from, to) {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed) return false;
  return allowed.includes(to);
}

/**
 * 断言状态转换合法，不合法抛错。
 *
 * 这是「不得伪造成功」的技术保障：任何想让 Run 变成 completed 的路径，
 * 都必须先处于 running 或 waiting，且经过显式转换。
 */
export function assertTransition(from, to, { runId = null, reason = null } = {}) {
  if (!RUN_STATUSES.includes(to)) {
    throw new RunStoreError(`未知 Run 状态：${String(to)}`, {
      code: RUN_ERROR.INVALID_INPUT, details: { runId, from, to },
    });
  }
  if (!RUN_STATUSES.includes(from)) {
    throw new RunStoreError(`未知当前状态：${String(from)}`, {
      code: RUN_ERROR.INVALID_INPUT, details: { runId, from, to },
    });
  }
  if (!canTransition(from, to)) {
    throw new RunStoreError(
      `非法状态转换：${from} → ${to}${reason ? `（${reason}）` : ''}`,
      { code: 'RUN_INVALID_TRANSITION', details: { runId, from, to, reason } },
    );
  }
  return true;
}

/** 是否为终态。 */
export function isTerminal(status) {
  return TERMINAL_STATUSES.includes(status);
}

/**
 * 事件类型 → 目标状态。用于在追加事件前校验转换合法性。
 * 返回 null 表示该事件不改变状态（如 RunProgressObserved）。
 */
export function targetStatusOfEvent(eventType, payload = {}) {
  switch (eventType) {
    case 'RunQueued': return 'queued';
    case 'RunDispatchStarted': return 'dispatching';
    case 'RunAccepted': return 'accepted';
    case 'RunStarted': return 'running';
    case 'RunWaiting': return 'waiting';
    case 'RunResumed': return 'running';
    case 'RunCancelRequested': return 'cancelling';
    case 'RunCancelConfirmed': return 'cancelled';
    case 'RunCompleted': return 'completed';
    case 'RunFailed': return 'failed';
    case 'RunCancelled': return 'cancelled';
    case 'RunOutcomeUnknown': return 'outcome_unknown';
    case 'RunReconciled': return payload.status ?? null;
    case 'RunProgressObserved': return null;
    case 'RunArtifactAttached': return null;
    case 'RunRequested': return 'requested';
    default: return null;
  }
}

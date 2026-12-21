// Readiness 计算（POC-07）。
//
// 严格条件：`production_ready` 不能因「单元测试通过」就成立。

/** Readiness 等级（从低到高）。 */
export const READINESS_LEVELS = Object.freeze([
  'locked',
  'development_only',
  'partially_hardened',
  'security_ready_for_review',
  'production_ready',
]);

/**
 * 计算 readiness。
 *
 * 规则（严格）：
 * - 有 blocking fail → 最多 partially_hardened
 * - 有 blocking locked（未初始化/未激活）→ 最多 security_ready_for_review
 * - 全部 ok 且无 warn → 才可能 production_ready
 *
 * @param {Array} checks 所有检查项
 */
export function computeReadiness(checks) {
  const blocking = checks.filter((c) => c.blocking);
  const fails = blocking.filter((c) => c.status === 'fail');
  const lockeds = blocking.filter((c) => c.status === 'locked');
  const warns = checks.filter((c) => c.status === 'warn');
  const allOk = checks.every((c) => c.status === 'ok' || c.status === 'not_applicable');

  const reasons = [];

  if (fails.length > 0) {
    reasons.push(`${fails.length} 项阻塞性失败`);
    return { level: 'partially_hardened', reasons, blocking: fails.map((c) => c.id) };
  }
  if (lockeds.length > 0) {
    reasons.push(`${lockeds.length} 项未初始化/未激活`);
    return { level: 'security_ready_for_review', reasons, blocking: lockeds.map((c) => c.id) };
  }
  if (warns.length > 0) {
    reasons.push(`${warns.length} 项警告`);
    return { level: 'partially_hardened', reasons, blocking: warns.map((c) => c.id) };
  }
  if (allOk) {
    reasons.push('全部检查通过');
    return { level: 'production_ready', reasons, blocking: [] };
  }
  reasons.push('存在未归类状态');
  return { level: 'development_only', reasons, blocking: [] };
}

/** 是否达到生产可用。 */
export function isProductionReady(readiness) {
  return readiness?.level === 'production_ready';
}

/** 生成人类可读的锁定原因列表。 */
export function blockingReasons(checks) {
  return checks
    .filter((c) => c.blocking && c.status !== 'ok')
    .map((c) => ({ id: c.id, status: c.status, detail: c.detail }));
}

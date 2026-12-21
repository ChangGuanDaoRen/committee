// 可信身份上下文（POC-03）。
//
// 核心要求：ActorContext 必须由 Authenticator 验证后签发，
// 外部不能通过构造普通对象、伪造字段或伪造 actorRef 得到有效身份。
//
// 实现手段：
// - 模块私有 WeakSet 记录「已签发」的上下文对象。
// - 上下文对象本身 frozen，字段不可改。
// - 只有本模块的 issueActorContext 能加入 WeakSet；外部即使拿到同形对象也不在集合里。
//
// 为什么不用 Symbol 字段：Symbol 只要被导出就可能被伪造；WeakSet 的键是对象引用，
// 外部无法把任意对象塞进闭包内的集合。
//
// 边界（必须诚实说明）：这防的是「同进程内的调用方伪造身份对象」。
// 拥有任意代码执行权的恶意模块可以调用本模块的导出函数自签身份——
// 那属于进程内不可防御的威胁，真正的隔离需要跨进程边界（后续 Runtime/Server）。

import crypto from 'node:crypto';
import { authError, AUTH_ERROR } from './errors.mjs';

/** 只有本模块能往里加。 */
const TRUSTED_CONTEXTS = new WeakSet();

/**
 * 上下文 → 签发它的认证器实例品牌（模块私有 WeakMap）。
 *
 * 为什么需要它：仅凭 TRUSTED_CONTEXTS 只能证明「某个 Authenticator 签发过」，
 * 不能证明「是**当前实例**的认证器签发的」。没有这一层，A 实例签发的测试身份
 * 就能拿去操作 B 实例，实例隔离形同虚设。
 *
 * 品牌对象只在本模块闭包内产生，外部无法伪造。
 */
const CONTEXT_ISSUER = new WeakMap();

/** 认证器实例品牌：只有 registerAuthenticatorBrand 能产生，WeakSet 保证不可伪造。 */
const AUTHENTICATOR_BRANDS = new WeakSet();

/** 已撤销的会话（按 sessionId 记录，便于撤销后即使对象还在也失效）。 */
const REVOKED_SESSIONS = new Set();

export const AUTH_METHODS = Object.freeze(['test-synthetic', 'unavailable']);

/**
 * 签发可信身份上下文。**只能由 Authenticator 调用。**
 * 这不是公开 API 的语义：它导出是因为 Authenticator 是独立模块。
 * 调用方必须自己保证只在验证通过后调用。
 */
export function issueActorContext({
  principalId,
  authenticationProviderId,
  authMethod,
  sessionId = null,
  proofId = null,
  ttlMs = 5 * 60 * 1000,
  now = Date.now(),
  issuerBrand = null,
} = {}) {
  if (typeof principalId !== 'string' || principalId.trim() === '') {
    throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, 'principalId 必须是非空字符串');
  }
  if (typeof authenticationProviderId !== 'string' || authenticationProviderId.trim() === '') {
    throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, 'authenticationProviderId 必须是非空字符串');
  }
  if (!AUTH_METHODS.includes(authMethod)) {
    throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, `未知 authMethod：${String(authMethod)}`);
  }
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
    throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, 'ttlMs 必须是正整数');
  }

  const effectiveSessionId = sessionId ?? `sess-${crypto.randomBytes(8).toString('hex')}`;
  const context = Object.freeze({
    principalId,
    authenticationProviderId,
    authenticatedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    expiresAtMs: now + ttlMs,
    sessionId: effectiveSessionId,
    proofId: proofId ?? `proof-${crypto.randomBytes(8).toString('hex')}`,
    authMethod,
  });
  TRUSTED_CONTEXTS.add(context);
  if (issuerBrand !== null) {
    if (!AUTHENTICATOR_BRANDS.has(issuerBrand)) {
      throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, 'issuerBrand 不是本模块签发的认证器品牌');
    }
    CONTEXT_ISSUER.set(context, issuerBrand);
  }
  return context;
}

/**
 * 创建一个认证器品牌对象。只能由 authenticator.mjs 在构造认证器时调用一次。
 * 外部无法把它塞进 AUTHENTICATOR_BRANDS。
 */
export function createAuthenticatorBrand() {
  const brand = Object.freeze({ __authenticatorBrand: true });
  AUTHENTICATOR_BRANDS.add(brand);
  return brand;
}

/** 该上下文是否由指定品牌签发。 */
export function isContextIssuedBy(context, brand) {
  if (brand === null || brand === undefined) return false;
  if (!AUTHENTICATOR_BRANDS.has(brand)) return false;
  return CONTEXT_ISSUER.get(context) === brand;
}

/**
 * 验证上下文是否可信且仍有效。
 * 任何一项不满足都抛错（默认拒绝），不返回布尔值——避免调用方忽略返回值。
 */
export function assertTrustedActorContext(context, { now = Date.now() } = {}) {
  if (context === null || context === undefined) {
    throw authError(AUTH_ERROR.ACTOR_CONTEXT_REQUIRED, '缺少 ActorContext');
  }
  if (typeof context !== 'object') {
    throw authError(AUTH_ERROR.ACTOR_CONTEXT_REQUIRED, 'ActorContext 必须是对象');
  }
  if (!TRUSTED_CONTEXTS.has(context)) {
    throw authError(
      AUTH_ERROR.ACTOR_CONTEXT_FORGED,
      'ActorContext 不是由 Authenticator 签发（疑似伪造的普通对象）',
    );
  }
  if (REVOKED_SESSIONS.has(context.sessionId)) {
    throw authError(AUTH_ERROR.ACTOR_CONTEXT_REVOKED, `会话已撤销：${context.sessionId}`, {
      sessionId: context.sessionId,
    });
  }
  if (!Number.isFinite(context.expiresAtMs)) {
    throw authError(AUTH_ERROR.ACTOR_CONTEXT_FORGED, 'ActorContext 缺少有效过期时间');
  }
  if (now >= context.expiresAtMs) {
    throw authError(
      AUTH_ERROR.ACTOR_CONTEXT_EXPIRED,
      `ActorContext 已过期（${context.expiresAt}）`,
      { expiresAt: context.expiresAt, principalId: context.principalId },
    );
  }
  return context;
}

/** 撤销某会话，使其后续所有验证失败。 */
export function revokeActorSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, 'sessionId 必须是非空字符串');
  }
  REVOKED_SESSIONS.add(sessionId);
}

/**
 * 从可信上下文派生 actorRef。
 * 命令调用者不能自行传 actorRef —— 它必须由这里生成。
 */
export function actorRefOf(context) {
  assertTrustedActorContext(context);
  return `principal:${context.principalId}`;
}

/** 是否可信（仅供测试断言，不用于权限判断）。 */
export function isTrustedActorContext(context) {
  return TRUSTED_CONTEXTS.has(context);
}

/** 仅供测试：清空撤销表，避免用例互相污染。 */
export function __resetActorContextStateForTests() {
  REVOKED_SESSIONS.clear();
}

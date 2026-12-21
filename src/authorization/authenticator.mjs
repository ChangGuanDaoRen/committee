// Authenticator 抽象与两种实现（POC-03）。
//
// 本阶段只实现：
// - UnavailableAuthenticator：生产默认，永远拒绝，不签发任何身份。
// - TestAuthenticator：仅测试/演示，签发内存中的合成身份，不持久化真实密钥。
//
// 明确不做：真实密码、WebAuthn、Ed25519 私钥存储、Root Bootstrap。
// 这些都需要用户确认后才能设计，本阶段不擅自实现。

import { authError, AUTH_ERROR } from './errors.mjs';
import {
  issueActorContext, revokeActorSession, assertTrustedActorContext,
  createAuthenticatorBrand, isContextIssuedBy,
} from './actor-context.mjs';

/**
 * 认证提供方接口。
 * 实现必须满足：只有验证通过才调用 issueActorContext。
 */
export function createAuthenticatorContract() {
  return Object.freeze({
    async authenticate() { throw new Error('未实现 authenticate'); },
    async verify() { throw new Error('未实现 verify'); },
    async revoke() { throw new Error('未实现 revoke'); },
  });
}

/**
 * 生产默认实现：永远拒绝。
 *
 * 没有配置真实凭据时，系统必须锁定——不能因为数据库里存在 kind=user-root
 * 的 Principal 就承认调用者是 Root。Principal 是领域类型，不是身份凭证。
 */
/** 系统创建的认证器实例集合（模块私有）。外部伪造的 {testOnly:true} 对象不在此集合内。 */
const SYSTEM_AUTHENTICATORS = new WeakSet();

/** 该认证器是否由系统工厂创建（不是外部伪造的同形对象）。 */
export function isSystemAuthenticator(instance) {
  return instance !== null && typeof instance === 'object' && SYSTEM_AUTHENTICATORS.has(instance);
}

export function createUnavailableAuthenticator({ reason = '未配置真实认证提供方' } = {}) {
  const deny = () => {
    throw authError(
      AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED,
      `生产模式已锁定：${reason}。不得由 Principal 类型或 actorRef 推断身份。`,
    );
  };
  const instance = Object.freeze({
    providerId: 'unavailable',
    mode: 'production_locked',
    testOnly: false,
    /**
     * 同步上下文校验。生产锁定态永远拒绝——即使有人把一个「看起来合法」的
     * ActorContext 传进来，也不承认。
     */
    assertContext() { return deny(); },
    async authenticate() { return deny(); },
    async verify() { return deny(); },
    async revoke() { return deny(); },
  });
  SYSTEM_AUTHENTICATORS.add(instance);
  return instance;
}

/**
 * 测试/演示用认证器：签发内存合成身份。
 *
 * 明确标注 test_only：
 * - 不持久化任何真实密钥或密码；
 * - 不读取数据库推断身份；
 * - 只在显式创建该实例时生效，生产入口不会默认加载。
 */
export function createTestAuthenticator({ ttlMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  /** sessionId → { principalId, createdAt } */
  const sessions = new Map();
  /** 本实例专属品牌：用来证明上下文确实是「我这个实例」签发的。 */
  const brand = createAuthenticatorBrand();

  const instance = Object.freeze({
    providerId: 'test-synthetic',
    mode: 'test_only',
    testOnly: true,

    /**
     * 同步校验上下文是否由**本实例**签发且仍有效。
     *
     * 这是实例绑定的关键：全局 assertTrustedActorContext 只能证明「某个认证器
     * 签发过」，A 实例的测试身份因此可以拿去操作 B 实例。这里额外要求
     * isContextIssuedBy(context, brand) —— 只有本实例签发才通过。
     *
     * 同步而非异步：授权写命令不能出现「Promise 忘了 await」的漏洞。
     */
    assertContext(context, { now: at = now() } = {}) {
      // 先走统一校验（伪造对象、过期、撤销都挡掉）
      const verified = assertTrustedActorContext(context, { now: at });
      // 再要求「本实例签发」
      if (!isContextIssuedBy(verified, brand)) {
        throw authError(
          AUTH_ERROR.ACTOR_CONTEXT_FORGED,
          `ActorContext 不是本 Committee 实例的认证器签发（provider=${verified.authenticationProviderId}）`,
          { sessionId: verified.sessionId },
        );
      }
      // 还要求该 session 仍在本实例的会话表里（revoke 会删除）
      if (!sessions.has(verified.sessionId)) {
        throw authError(AUTH_ERROR.ACTOR_CONTEXT_REVOKED, `会话不在本实例的会话表中：${verified.sessionId}`);
      }
      return verified;
    },

    /**
     * 合成认证：只要给出 principalId 就签发。
     * 这是「测试专用」的全部含义：它不做任何真实身份验证。
     */
    async authenticate({ principalId } = {}) {
      if (typeof principalId !== 'string' || principalId.trim() === '') {
        throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, 'principalId 必须是非空字符串');
      }
      const context = issueActorContext({
        principalId,
        authenticationProviderId: 'test-synthetic',
        authMethod: 'test-synthetic',
        ttlMs,
        now: now(),
        issuerBrand: brand,
      });
      sessions.set(context.sessionId, { principalId, createdAt: context.authenticatedAt });
      return context;
    },

    /** 验证上下文是否由本实例签发且仍有效。 */
    async verify(context) {
      return this.assertContext(context, { now: now() });
    },

    /** 撤销会话。 */
    async revoke(context) {
      const sessionId = typeof context === 'string' ? context : context?.sessionId;
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw authError(AUTH_ERROR.AUTHENTICATION_FAILED, '撤销需要 sessionId');
      }
      sessions.delete(sessionId);
      revokeActorSession(sessionId);
      return true;
    },

    /** 仅供测试断言。 */
    __sessionCountForTests() { return sessions.size; },
  });
  SYSTEM_AUTHENTICATORS.add(instance);
  return instance;
}

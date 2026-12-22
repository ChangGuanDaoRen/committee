// WebAuthn / Passkey 认证服务（POC-08）。
//
// 用 @simplewebauthn/server 做真实签名验证，不自行实现 WebAuthn 密码学。
//
// 设计要点：
//   1. Origin 与 RP ID 严格白名单，不接受请求体自称。
//   2. Challenge 一次性，存库时只存 SHA-256。
//   3. 签名计数器单调递增，回退视为克隆攻击。
//   4. 登录失败限速。
//   5. Root Enrollment 只做一次，成功后永久关闭入口。
//   6. **不自动执行 Enrollment** —— 只提供流程与验证。
//
// 边界（必须诚实）：
// - 本模块只验证断言，不管理浏览器端凭据。
// - 本模块不创建真实 Root；Enrollment 由用户亲自触发。

import crypto from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { authDomainError, AUTH_DOMAIN_ERROR } from './auth-errors.mjs';
import { CHALLENGE_PURPOSE, CREDENTIAL_STATUS } from './auth-store.mjs';

/** 认证策略默认值。 */
export const AUTH_POLICY_DEFAULTS = Object.freeze({
  rpName: 'Committee',
  rpId: 'localhost',
  origins: Object.freeze(['http://localhost:7801']),
  challengeTtlMs: 5 * 60 * 1000,
  sessionAbsoluteTtlMs: 8 * 60 * 60 * 1000,
  sessionIdleTtlMs: 30 * 60 * 1000,
  maxLoginFailures: 5,
  loginWindowMs: 5 * 60 * 1000,
  loginLockMs: 5 * 60 * 1000,
  requireUserVerification: true,
});

/**
 * 校验 Origin 白名单。
 *
 * 只接受配置中列出的精确 Origin；不做前缀/通配匹配。
 */
export function assertOriginAllowed(origin, { origins }) {
  if (typeof origin !== 'string' || origin === '') {
    throw authDomainError(AUTH_DOMAIN_ERROR.ORIGIN_MISMATCH, '缺少 Origin');
  }
  if (!origins.includes(origin)) {
    throw authDomainError(
      AUTH_DOMAIN_ERROR.ORIGIN_MISMATCH,
      `Origin 不在白名单：${origin.slice(0, 80)}`,
      { origin: origin.slice(0, 120) },
    );
  }
  return origin;
}

/** 校验 RP ID 精确匹配。 */
export function assertRpIdMatches(expectedRpId, actualRpId) {
  if (actualRpId !== expectedRpId) {
    throw authDomainError(
      AUTH_DOMAIN_ERROR.RP_ID_MISMATCH,
      `RP ID 不匹配（期望 ${expectedRpId}）`,
    );
  }
  return actualRpId;
}

/**
 * 创建 WebAuthn 认证服务。
 *
 * @param {object} options
 * @param {object} options.store Auth Store
 * @param {object} [options.policy] 覆盖默认策略
 * @param {function} [options.now]
 */
export function createWebAuthnService({ store, policy = {}, now = () => Date.now() } = {}) {
  if (!store || typeof store.createChallenge !== 'function') {
    throw authDomainError(AUTH_DOMAIN_ERROR.INVALID_INPUT, '需要 Auth Store');
  }
  const cfg = { ...AUTH_POLICY_DEFAULTS, ...policy };
  // 冻结 origin 列表，防止运行期被改
  const origins = Object.freeze([...cfg.origins]);

  /** 检查限速。 */
  function checkLimit(bucketKey) {
    const r = store.checkRateLimit({ bucketKey });
    if (r.locked) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.RATE_LIMITED,
        `登录尝试过多，已锁定至 ${new Date(r.lockedUntilMs).toISOString()}`,
        { lockedUntilMs: r.lockedUntilMs },
      );
    }
  }

  function recordFailure(bucketKey) {
    store.recordFailure({
      bucketKey,
      windowMs: cfg.loginWindowMs,
      maxFailures: cfg.maxLoginFailures,
      lockMs: cfg.loginLockMs,
    });
  }

  /**
   * 开始 Root Enrollment 注册。
   *
   * 返回给浏览器的 options 由 @simplewebauthn/server 生成。
   * 这里只创建 challenge 并暂存，不做任何「注册成功」的假定。
   */
  async function beginRootEnrollment({ principalId = 'user-root', origin, userAgent = '' } = {}) {
    assertOriginAllowed(origin, { origins });

    const state = store.getRootEnrollmentState();
    if (state.status === 'enrolled') {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.ROOT_ALREADY_ENROLLED,
        'Root 已注册，初始注册入口已永久关闭',
      );
    }
    if (state.enrollmentClosed) {
      throw authDomainError(AUTH_DOMAIN_ERROR.ENROLLMENT_CLOSED, '初始注册入口已关闭');
    }

    // 排除已存在的凭据，避免重复注册同一认证器
    const existing = store.listCredentials({ principalId, includeRevoked: false });

    const options = await generateRegistrationOptions({
      rpName: cfg.rpName,
      rpID: cfg.rpId,
      userID: Buffer.from(principalId, 'utf8'),
      userName: principalId,
      userDisplayName: 'Committee Root',
      attestationType: 'none',
      excludeCredentials: existing.map((c) => ({
        id: c.credentialId,
        transports: c.transports ?? undefined,
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: cfg.requireUserVerification ? 'required' : 'preferred',
      },
      supportedAlgorithmIDs: [-7, -257], // ES256, RS256
    });

    // 直接登记 @simplewebauthn/server 生成的 challenge（库里只存它的 SHA-256）。
    // 不自己另生成一个：否则库里存的和要验证的不是同一个值。
    store.createChallenge({
      purpose: CHALLENGE_PURPOSE.ROOT_ENROLLMENT,
      principalId,
      payload: { rpId: cfg.rpId, origin },
      ttlMs: cfg.challengeTtlMs,
      challengeOverride: options.challenge,
    });

    store.audit({
      eventType: 'registration_started',
      principalId,
      detail: { rpId: cfg.rpId, origin, userAgent: String(userAgent).slice(0, 120) },
    });

    return { options, principalId, rpId: cfg.rpId };
  }

  /**
   * 完成 Root Enrollment 注册验证。
   *
   * 只有 verifyRegistrationResponse 返回 verified=true 才写凭据。
   */
  async function completeRootEnrollment({
    principalId = 'user-root', response, origin, expectedChallenge,
  } = {}) {
    assertOriginAllowed(origin, { origins });

    const state = store.getRootEnrollmentState();
    if (state.status === 'enrolled') {
      throw authDomainError(AUTH_DOMAIN_ERROR.ROOT_ALREADY_ENROLLED, 'Root 已注册');
    }

    // 消费 challenge（一次性）
    store.consumeChallenge({
      challenge: expectedChallenge,
      purpose: CHALLENGE_PURPOSE.ROOT_ENROLLMENT,
      principalId,
      consumedBy: 'root-enrollment',
    });

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: cfg.rpId,
        requireUserVerification: cfg.requireUserVerification,
      });
    } catch (error) {
      store.audit({
        eventType: 'registration_failed',
        principalId,
        detail: { reason: String(error?.message ?? error).slice(0, 200) },
        outcome: 'failed',
      });
      throw authDomainError(
        AUTH_DOMAIN_ERROR.REGISTRATION_FAILED,
        `注册验证失败：${String(error?.message ?? error).slice(0, 160)}`,
      );
    }

    if (!verification.verified || !verification.registrationInfo) {
      store.audit({
        eventType: 'registration_failed',
        principalId, detail: { verified: false }, outcome: 'failed',
      });
      throw authDomainError(AUTH_DOMAIN_ERROR.REGISTRATION_FAILED, '注册未被验证通过');
    }

    const info = verification.registrationInfo;
    const credential = info.credential ?? {};
    const credentialId = credential.id ?? info.credentialID;
    const publicKey = credential.publicKey ?? info.credentialPublicKey;

    if (!credentialId || !publicKey) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.REGISTRATION_FAILED,
        '验证结果缺少 credentialId 或 publicKey',
      );
    }

    store.addCredential({
      credentialId,
      principalId,
      publicKey: Buffer.from(publicKey),
      counter: Number(credential.counter ?? info.counter ?? 0),
      transports: credential.transports ?? [],
      deviceType: info.credentialDeviceType ?? null,
      backedUp: info.credentialBackedUp === true,
      label: 'Root Passkey',
    });

    // 标记 Root 已注册（一次性；同时永久关闭初始注册入口）
    store.markRootEnrolled({ principalId });

    store.audit({
      eventType: 'registration_succeeded',
      principalId, credentialId,
      detail: { deviceType: info.credentialDeviceType ?? null, backedUp: info.credentialBackedUp === true },
    });

    return {
      verified: true,
      credentialId,
      principalId,
      rootEnrolled: true,
      enrollmentClosed: true,
    };
  }

  /**
   * 开始注册**额外**凭据（第二把 / 第三把 Passkey）。
   *
   * 与 Root Enrollment 的区别：
   * - 不创建 Root（Root 必须已存在）
   * - 不关闭任何入口
   * - 必须由已认证的 Root 会话发起（调用方负责校验 Session）
   */
  async function beginAdditionalCredential({ principalId = 'user-root', origin, userAgent = '' } = {}) {
    assertOriginAllowed(origin, { origins });

    const state = store.getRootEnrollmentState();
    if (state.status !== 'enrolled') {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.ROOT_NOT_ENROLLED,
        'Root 尚未注册，不能添加额外凭据',
      );
    }
    if (state.enrolledPrincipalId !== principalId) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.REGISTRATION_FAILED,
        '只能为本主体添加凭据',
      );
    }

    const existing = store.listCredentials({ principalId, includeRevoked: false });

    const options = await generateRegistrationOptions({
      rpName: cfg.rpName,
      rpID: cfg.rpId,
      userID: Buffer.from(principalId, 'utf8'),
      userName: principalId,
      userDisplayName: 'Committee Root',
      attestationType: 'none',
      // 排除已有凭据，避免重复注册同一认证器
      excludeCredentials: existing.map((c) => ({
        id: c.credentialId,
        transports: c.transports ?? undefined,
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: cfg.requireUserVerification ? 'required' : 'preferred',
      },
      supportedAlgorithmIDs: [-7, -257],
    });

    store.createChallenge({
      purpose: CHALLENGE_PURPOSE.REGISTRATION,
      principalId,
      payload: { rpId: cfg.rpId, origin, mode: 'additional' },
      ttlMs: cfg.challengeTtlMs,
      challengeOverride: options.challenge,
    });

    store.audit({
      eventType: 'registration_started',
      principalId,
      detail: { mode: 'additional', existingCount: existing.length, origin },
    });

    return { options, principalId, rpId: cfg.rpId, mode: 'additional' };
  }

  /**
   * 完成额外凭据注册。
   *
   * 不修改 Root Enrollment 状态；只新增一条凭据。
   */
  async function completeAdditionalCredential({
    principalId = 'user-root', response, origin, expectedChallenge, label = '',
  } = {}) {
    assertOriginAllowed(origin, { origins });

    const state = store.getRootEnrollmentState();
    if (state.status !== 'enrolled') {
      throw authDomainError(AUTH_DOMAIN_ERROR.ROOT_NOT_ENROLLED, 'Root 尚未注册');
    }

    store.consumeChallenge({
      challenge: expectedChallenge,
      purpose: CHALLENGE_PURPOSE.REGISTRATION,
      principalId,
      consumedBy: 'additional-credential',
    });

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: cfg.rpId,
        requireUserVerification: cfg.requireUserVerification,
      });
    } catch (error) {
      store.audit({
        eventType: 'registration_failed',
        principalId,
        detail: { mode: 'additional', reason: String(error?.message ?? error).slice(0, 200) },
        outcome: 'failed',
      });
      throw authDomainError(
        AUTH_DOMAIN_ERROR.REGISTRATION_FAILED,
        `额外凭据注册验证失败：${String(error?.message ?? error).slice(0, 160)}`,
      );
    }

    if (!verification.verified || !verification.registrationInfo) {
      throw authDomainError(AUTH_DOMAIN_ERROR.REGISTRATION_FAILED, '注册未被验证通过');
    }

    const info = verification.registrationInfo;
    const credential = info.credential ?? {};
    const credentialId = credential.id ?? info.credentialID;
    const publicKey = credential.publicKey ?? info.credentialPublicKey;
    if (!credentialId || !publicKey) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.REGISTRATION_FAILED,
        '验证结果缺少 credentialId 或 publicKey',
      );
    }

    store.addCredential({
      credentialId,
      principalId,
      publicKey: Buffer.from(publicKey),
      counter: Number(credential.counter ?? info.counter ?? 0),
      transports: credential.transports ?? [],
      deviceType: info.credentialDeviceType ?? null,
      backedUp: info.credentialBackedUp === true,
      label: String(label).slice(0, 60) || `Passkey ${Date.now().toString(36)}`,
    });

    store.audit({
      eventType: 'registration_succeeded',
      principalId, credentialId,
      detail: { mode: 'additional', label },
    });

    return {
      verified: true,
      credentialId,
      principalId,
      mode: 'additional',
      credentialCount: store.listCredentials({ principalId }).length,
    };
  }

  /**
   * 修改凭据标签。
   */
  function renameCredential({ credentialId, label }) {
    if (typeof credentialId !== 'string' || credentialId === '') {
      throw authDomainError(AUTH_DOMAIN_ERROR.INVALID_INPUT, 'credentialId 必填');
    }
    store.renameCredential({ credentialId, label: String(label ?? '').slice(0, 60) });
    return store.getCredential(credentialId);
  }

  /**
   * 撤销凭据（保护最后一个）。
   *
   * 撤销最后一个 active 凭据会导致无法登录，因此默认拒绝。
   */
  function revokeCredential({ credentialId, principalId = 'user-root', reason = '', force = false }) {
    const active = store.listCredentials({ principalId });
    const target = active.find((c) => c.credentialId === credentialId);
    if (!target) {
      throw authDomainError(AUTH_DOMAIN_ERROR.CREDENTIAL_NOT_FOUND, '凭据不存在或已撤销');
    }
    if (active.length <= 1 && force !== true) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.CREDENTIAL_REVOKED,
        '这是最后一个 active 凭据，撤销后将无法登录。'
        + '请先注册第二把 Passkey，或在明确知情时使用 force。',
      );
    }
    return store.revokeCredential({ credentialId, reason });
  }

  /**
   * 开始认证（登录）。
   */
  async function beginAuthentication({ principalId = 'user-root', origin, userAgent = '' } = {}) {
    assertOriginAllowed(origin, { origins });
    checkLimit(`login:${principalId}`);

    const credentials = store.listCredentials({ principalId, includeRevoked: false });
    if (credentials.length === 0) {
      throw authDomainError(
        AUTH_DOMAIN_ERROR.CREDENTIAL_NOT_FOUND,
        '该主体没有可用凭据',
      );
    }

    const options = await generateAuthenticationOptions({
      rpID: cfg.rpId,
      allowCredentials: credentials.map((c) => ({ id: c.credentialId })),
      userVerification: cfg.requireUserVerification ? 'required' : 'preferred',
    });

    // 登记生成器的 challenge
    store.createChallenge({
      purpose: CHALLENGE_PURPOSE.AUTHENTICATION,
      principalId,
      payload: { rpId: cfg.rpId, origin },
      ttlMs: cfg.challengeTtlMs,
      challengeOverride: options.challenge,
    });

    store.audit({
      eventType: 'authentication_started',
      principalId, detail: { origin, userAgent: String(userAgent).slice(0, 120) },
    });

    return { options, principalId, rpId: cfg.rpId };
  }

  /**
   * 完成认证（登录），签发会话。
   *
   * 只有验证通过才创建会话；失败一律记录审计并累加限速。
   */
  async function completeAuthentication({
    principalId = 'user-root', response, origin, expectedChallenge,
    userAgent = '', remoteAddr = '',
  } = {}) {
    assertOriginAllowed(origin, { origins });
    checkLimit(`login:${principalId}`);

    const credentialId = response?.id;
    if (typeof credentialId !== 'string' || credentialId === '') {
      recordFailure(`login:${principalId}`);
      throw authDomainError(AUTH_DOMAIN_ERROR.AUTHENTICATION_FAILED, '认证响应缺少凭据 ID');
    }

    const stored = store.getCredential(credentialId);
    if (!stored) {
      recordFailure(`login:${principalId}`);
      store.audit({
        eventType: 'authentication_failed', principalId, credentialId,
        detail: { reason: 'credential_not_found' }, outcome: 'failed',
      });
      throw authDomainError(AUTH_DOMAIN_ERROR.CREDENTIAL_NOT_FOUND, '凭据不存在');
    }
    if (stored.status !== CREDENTIAL_STATUS.ACTIVE) {
      recordFailure(`login:${principalId}`);
      throw authDomainError(
        AUTH_DOMAIN_ERROR.CREDENTIAL_REVOKED,
        `凭据状态：${stored.status}`,
      );
    }
    if (stored.principalId !== principalId) {
      recordFailure(`login:${principalId}`);
      throw authDomainError(
        AUTH_DOMAIN_ERROR.AUTHENTICATION_FAILED,
        '凭据不属于该主体',
      );
    }

    // 消费 challenge
    try {
      store.consumeChallenge({
        challenge: expectedChallenge,
        purpose: CHALLENGE_PURPOSE.AUTHENTICATION,
        principalId,
        consumedBy: 'authentication',
      });
    } catch (error) {
      recordFailure(`login:${principalId}`);
      throw error;
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: cfg.rpId,
        credential: {
          id: stored.credentialId,
          publicKey: new Uint8Array(stored.publicKey),
          counter: stored.counter,
          transports: stored.transports ?? undefined,
        },
        requireUserVerification: cfg.requireUserVerification,
      });
    } catch (error) {
      recordFailure(`login:${principalId}`);
      store.audit({
        eventType: 'authentication_failed', principalId, credentialId,
        detail: { reason: String(error?.message ?? error).slice(0, 200) }, outcome: 'failed',
      });
      throw authDomainError(
        AUTH_DOMAIN_ERROR.AUTHENTICATION_FAILED,
        `认证验证失败：${String(error?.message ?? error).slice(0, 160)}`,
      );
    }

    if (!verification.verified) {
      recordFailure(`login:${principalId}`);
      store.audit({
        eventType: 'authentication_failed', principalId, credentialId,
        detail: { verified: false }, outcome: 'failed',
      });
      throw authDomainError(AUTH_DOMAIN_ERROR.AUTHENTICATION_FAILED, '认证未被验证通过');
    }

    // 计数器单调递增（回退视为克隆）
    const newCounter = Number(verification.authenticationInfo?.newCounter ?? 0);
    if (newCounter !== 0) {
      store.updateCounter({ credentialId, newCounter });
    }

    // 签发会话（登录后轮换：新会话 ID，不复用旧的）
    const sessionId = crypto.randomBytes(32).toString('base64url');
    const session = store.createSession({
      sessionId,
      principalId,
      credentialId,
      absoluteTtlMs: cfg.sessionAbsoluteTtlMs,
      idleTtlMs: cfg.sessionIdleTtlMs,
      userAgent, remoteAddr,
    });

    store.clearRateLimit({ bucketKey: `login:${principalId}` });
    store.audit({
      eventType: 'authentication_succeeded',
      principalId, credentialId, detail: { remoteAddr: String(remoteAddr).slice(0, 64) },
    });

    return {
      verified: true,
      principalId,
      credentialId,
      sessionId,
      sessionHash: session.sessionHash,
      absoluteExpiresMs: session.absoluteExpiresMs,
      idleExpiresMs: session.idleExpiresMs,
    };
  }

  /** 校验会话。 */
  function validateSession(sessionId) {
    return store.validateSession({ sessionId, idleTtlMs: cfg.sessionIdleTtlMs });
  }

  /** 登出。 */
  function logout(sessionId) {
    return store.revokeSession({ sessionId, reason: 'logout' });
  }

  return Object.freeze({
    policyVersion: store.policyVersion,
    rpId: cfg.rpId,
    origins,
    requireUserVerification: cfg.requireUserVerification,

    beginRootEnrollment, completeRootEnrollment,
    beginAdditionalCredential, completeAdditionalCredential,
    renameCredential, revokeCredential,
    beginAuthentication, completeAuthentication,
    validateSession, logout,

    /** Root 状态（供 UI/CLI 展示，不泄漏凭据）。 */
    getRootStatus() {
      const state = store.getRootEnrollmentState();
      const creds = store.listCredentials({ principalId: state.enrolledPrincipalId ?? 'user-root' });
      return {
        status: state.status,
        enrolled: state.status === 'enrolled',
        enrollmentClosed: state.enrollmentClosed,
        enrolledAt: state.enrolledAt,
        credentialCount: creds.length,
        policyVersion: state.policyVersion,
        // 凭据冗余健康度：>=2 才算有恢复冗余
        hasRedundancy: creds.length >= 2,
        redundancyWarning: creds.length === 0
          ? '没有任何可用凭据，无法登录'
          : (creds.length === 1
            ? '只有一把 Passkey：丢失后将无法登录，建议注册第二把'
            : null),
        credentials: creds.map((c) => ({
          credentialIdPrefix: String(c.credentialId).slice(0, 12),
          label: c.label,
          createdAt: c.createdAt,
          lastUsedAt: c.lastUsedAt,
          status: c.status,
          deviceType: c.deviceType,
          backedUp: c.backedUp,
        })),
      };
    },
  });
}

// 服务端 Session 管理（POC-06）。
//
// 关键约束：
// 1. Session 只保存在服务器进程内存，不持久化。
// 2. Token 高熵随机，不进 URL。
// 3. Cookie 由调用方设置 HttpOnly + SameSite=Strict。
// 4. 登出即撤销。
// 5. Demo 模式退出时所有 Session 失效。
// 6. 不把 ActorContext 序列化回浏览器。
// 7. Demo Actor 只能通过服务端固定别名表切换。

import crypto from 'node:crypto';

/** Session 默认有效期。 */
export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000; // 30 分钟

export const SESSION_COOKIE_NAME = 'committee_sid';

/**
 * 创建 Session Registry。
 *
 * @param {object} options
 * @param {function} options.authenticate (principalId) => ActorContext
 * @param {object} [options.demoPersonas] 固定别名 → principalId
 * @param {number} [options.ttlMs]
 */
export function createSessionRegistry({
  authenticate, demoPersonas = null, ttlMs = DEFAULT_SESSION_TTL_MS, now = () => Date.now(),
}) {
  /** sessionId → { principalId, actorContext, createdAt, expiresAt, persona } */
  const sessions = new Map();

  /**
   * 用固定别名创建 Session。
   *
   * 浏览器只能提交别名，不能提交任意 principalId。
   */
  async function createForPersona(personaAlias) {
    if (!demoPersonas) {
      throw new Error('本模式未配置 Demo 身份');
    }
    const principalId = demoPersonas[personaAlias];
    if (!principalId) {
      throw new Error(`未知 Demo 身份：${String(personaAlias)}`);
    }
    const actorContext = await authenticate(principalId);
    const sessionId = crypto.randomBytes(32).toString('base64url');
    const at = now();
    sessions.set(sessionId, {
      sessionId,
      principalId,
      actorContext,
      persona: personaAlias,
      createdAt: at,
      expiresAt: at + ttlMs,
    });
    return { sessionId, persona: personaAlias, principalId };
  }

  /** 取 Session（校验过期）。 */
  function get(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return null;
    if (now() >= s.expiresAt) {
      sessions.delete(sessionId);
      return null;
    }
    return s;
  }

  /** 撤销单个 Session。 */
  function revoke(sessionId) {
    return sessions.delete(sessionId);
  }

  /** 撤销全部（Demo 退出）。 */
  function revokeAll() {
    const n = sessions.size;
    sessions.clear();
    return n;
  }

  /** 列出 Demo 别名（供 UI 选择）。 */
  function listPersonas() {
    if (!demoPersonas) return [];
    return Object.keys(demoPersonas).map((alias) => ({ alias }));
  }

  return Object.freeze({
    createForPersona, get, revoke, revokeAll, listPersonas,
    size: () => sessions.size,
  });
}

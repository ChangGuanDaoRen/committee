// App 装配（POC-06）。
//
// 把 Committee 实例、Session、CSRF、API、路由、静态服务组装成一个可启动的本地服务。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionRegistry, SESSION_COOKIE_NAME } from './session-registry.mjs';
import { createCsrfTokens, createRateLimiter } from './http-security.mjs';
import { createApi } from './api/index-api.mjs';
import { createRouter } from './router.mjs';
import { createStaticServer } from './static-server.mjs';
import { startHttpServer } from './http-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(here, '../../public');

/**
 * 创建本地控制台 App。
 *
 * @param {object} options
 * @param {object} options.committee openCommittee 的返回
 * @param {string} options.mode 'production_locked' | 'test_only'
 * @param {object} [options.demoPersonas] 别名 → principalId（仅 test_only）
 * @param {string} [options.publicDir]
 * @param {number} [options.port]
 */
export function createApp({
  committee, mode, demoPersonas = null, publicDir = DEFAULT_PUBLIC_DIR, port = 0,
  version = '0.6.0',
}) {
  const sessions = createSessionRegistry({
    authenticate: (principalId) => committee.authenticator.authenticate({ principalId }),
    demoPersonas: mode === 'test_only' ? demoPersonas : null,
  });
  const csrf = createCsrfTokens();
  const rateLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 600 });

  const api = createApi({ committee, sessions, csrf, mode, version });

  const setSessionCookie = (res, sessionId) => {
    res.setHeader('Set-Cookie',
      `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`);
  };
  const clearSessionCookie = (res) => {
    res.setHeader('Set-Cookie',
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  };

  const router = createRouter({
    api, sessions, csrf, rateLimiter, setSessionCookie, clearSessionCookie,
  });
  const staticServer = createStaticServer({ root: publicDir });

  async function start() {
    const http = await startHttpServer({ router, staticServer, port });
    return {
      ...http,
      sessions,
      csrf,
      api,
      async stop() {
        sessions.revokeAll();
        await http.close();
      },
    };
  }

  return { start, sessions, csrf, api, router, staticServer };
}

// HTTP Server（POC-06）。
//
// 只绑定 127.0.0.1，不开放局域网 / 公网 / CORS / UPnP / 隧道。

import http from 'node:http';
import { assertAllowedHost, securityHeaders } from './http-security.mjs';
import { HttpError, HTTP_ERROR, sendJson } from './http-errors.mjs';

/**
 * 创建并启动本地 HTTP Server。
 *
 * @param {object} options
 * @param {object} options.router 路由（handle(req,res)）
 * @param {object} options.staticServer 静态服务
 * @param {number} [options.port=0] 0 表示随机可用端口
 * @param {string} [options.host='127.0.0.1']
 */
export async function startHttpServer({
  router, staticServer, port = 0, host = '127.0.0.1',
}) {
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`只允许绑定 loopback，收到：${host}`);
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Host Header 校验（所有请求）
      assertAllowedHost(req.headers.host, { expectedPort: req.socket.localPort });

      const url = new URL(req.url, `http://${req.headers.host}`);

      if (url.pathname.startsWith('/api/')) {
        await router.handle(req, res);
        return;
      }

      // 静态资源
      staticServer.handle(req, res, url.pathname);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      sendJson(res, status, {
        error: {
          code: error?.code ?? HTTP_ERROR.INTERNAL,
          message: status >= 500 ? '服务器内部错误' : (error?.message ?? '请求失败'),
        },
      }, securityHeaders({ isApi: true }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const actualPort = address.port;

  return {
    server,
    port: actualPort,
    host,
    url: `http://${host}:${actualPort}`,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

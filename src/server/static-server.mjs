// 静态文件服务（POC-06）。
//
// 安全要求：
// - 严格路径穿越防护
// - 只服务白名单扩展名
// - 不允许目录列表
// - 不允许加载 HTML/SVG/脚本以外的可执行内容
// - 拒绝源映射、隐藏文件

import fs from 'node:fs';
import path from 'node:path';
import { HttpError, HTTP_ERROR } from './http-errors.mjs';
import { securityHeaders } from './http-security.mjs';

/** 允许服务的扩展名 → Content-Type。 */
const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
});

/**
 * 创建静态文件处理器。
 *
 * @param {object} options
 * @param {string} options.root 静态根目录（public/）
 */
export function createStaticServer({ root }) {
  const resolvedRoot = path.resolve(root);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`静态目录不存在：${resolvedRoot}`);
  }

  /**
   * 解析请求路径到真实文件路径，拒绝越界。
   */
  function resolvePath(urlPath) {
    // 去掉查询串由调用方处理；这里只处理 pathname
    let clean = decodeURIComponent(urlPath);
    // 拒绝 null 字节
    if (clean.includes('\0')) {
      throw new HttpError(400, HTTP_ERROR.BAD_REQUEST, '路径非法');
    }
    // 拒绝隐藏文件与源映射
    if (/(^|\/)\.(?!well-known)/.test(clean) || clean.endsWith('.map')) {
      throw new HttpError(404, HTTP_ERROR.NOT_FOUND, '资源不存在');
    }
    if (clean === '/' || clean === '') clean = '/index.html';

    const target = path.resolve(resolvedRoot, `.${clean}`);
    // 严格前缀检查：必须落在 root 内
    if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
      throw new HttpError(403, HTTP_ERROR.FORBIDDEN, '路径越界');
    }
    return target;
  }

  /**
   * 处理静态请求。
   */
  function handle(req, res, urlPath) {
    let target;
    try {
      target = resolvePath(urlPath);
    } catch (error) {
      const status = error?.status ?? 404;
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders() });
      res.end(status === 403 ? 'Forbidden' : 'Not Found');
      return;
    }

    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders() });
      res.end('Not Found');
      return;
    }

    // 不允许目录（不做目录列表）
    if (stat.isDirectory()) {
      const indexPath = path.join(target, 'index.html');
      if (fs.existsSync(indexPath)) {
        target = indexPath;
        stat = fs.statSync(target);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders() });
        res.end('Not Found');
        return;
      }
    }

    const ext = path.extname(target).toLowerCase();
    const contentType = MIME_TYPES[ext];
    if (!contentType) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders() });
      res.end('Not Found');
      return;
    }

    const buf = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': buf.length,
      ...securityHeaders(),
    });
    res.end(buf);
  }

  return { handle, resolvePath, root: resolvedRoot };
}

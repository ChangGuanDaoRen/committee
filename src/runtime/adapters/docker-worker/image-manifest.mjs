// Worker Image Manifest（POC-09）。
//
// 镜像供应链的最小可信记录：基础镜像 digest、依赖锁 Hash、构建上下文 Hash、
// 构建时间、镜像身份。没有这些就不能声称镜像可信。
//
// 硬约束：
//   - 基础镜像必须固定 digest（不接受 latest / 可变 tag）
//   - 必须记录依赖锁文件 Hash
//   - 必须记录构建上下文摘要（防止上下文被偷换）
//   - 镜像身份由 digest 唯一确定

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../../../persistence/canonical-json.mjs';

/** Worker 镜像 Manifest 版本。 */
export const WORKER_IMAGE_MANIFEST_VERSION = 1;

/** Dockerfile 模板（写入构建上下文，不依赖外部仓库）。 */
export const WORKER_DOCKERFILE = `# Committee Worker 镜像（POC-09）
# 由 Committee 生成，不使用第三方镜像作为运行时基底。
ARG BASE_IMAGE
FROM \${BASE_IMAGE}

# 非 root 用户：uid/gid 1000（与 sandbox-policy 的 --user 1000:1000 一致）
RUN addgroup -g 1000 worker 2>/dev/null || true \\
 && adduser -u 1000 -G worker -s /sbin/nologin -D worker 2>/dev/null || true

WORKDIR /app

# 只复制 Worker 运行必需的文件（由 Build Context 白名单决定）
COPY --chown=1000:1000 app/ /app/

# 只读源码 + 可写 workspace（workspace 由运行时挂载）
USER 1000:1000

# stdout 只用于 Bridge 协议；日志走 stderr
ENTRYPOINT ["node", "/app/worker-entry.mjs"]
`;

/** Worker 入口模板（容器内执行）。 */
export const WORKER_ENTRY_TEMPLATE = `#!/usr/bin/env node
// Committee Worker 容器入口（POC-09）。
//
// 容器内只做一件事：通过 stdin/stdout Bridge 与 Parent 通信。
// 不读环境变量里的凭据，不连数据库，不连网络。

process.stderr.write('[container-worker] 启动\\n');

const { main } = await import('./bridge/worker.mjs');
await main();
`;

/**
 * 计算文件/目录的 SHA-256。
 */
export function hashPath(target) {
  const hash = crypto.createHash('sha256');
  if (fs.statSync(target).isFile()) {
    hash.update(fs.readFileSync(target));
    return hash.digest('hex');
  }
  // 目录：按相对路径排序后逐个哈希（内容 + 路径都参与）
  const walk = (dir, base) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = base ? path.join(base, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(rel.replace(/\\/g, '/'));
        hash.update('\0');
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(target, '');
  return hash.digest('hex');
}

/**
 * 校验基础镜像必须是固定 digest。
 */
export function assertBaseImagePinned(baseImage) {
  if (typeof baseImage !== 'string' || baseImage.trim() === '') {
    return { ok: false, reason: '必须提供基础镜像' };
  }
  const m = /^[^@\s]+@sha256:([0-9a-f]{64})$/.exec(baseImage.trim());
  if (!m) {
    return {
      ok: false,
      reason: `基础镜像必须固定 digest（name@sha256:<64hex>），拒绝可变 tag：${baseImage.slice(0, 60)}`,
    };
  }
  return { ok: true, digest: `sha256:${m[1]}` };
}

/**
 * 构建 Worker Image Manifest。
 *
 * @param {object} options
 * @param {string} options.baseImage 固定 digest 的基础镜像
 * @param {string} options.buildContextDir 构建上下文目录
 * @param {string} [options.lockfilePath] 依赖锁文件（package-lock.json）
 * @param {string} [options.imageRef] 构建出的镜像引用（含 digest）
 * @param {function} [options.now]
 */
export function buildWorkerImageManifest({
  baseImage, buildContextDir, lockfilePath = null,
  imageRef = null, now = () => Date.now(),
} = {}) {
  const base = assertBaseImagePinned(baseImage);
  if (!base.ok) {
    throw new Error(`基础镜像不合规：${base.reason}`);
  }
  if (typeof buildContextDir !== 'string' || !fs.existsSync(buildContextDir)) {
    throw new Error(`构建上下文不存在：${buildContextDir}`);
  }

  const contextHash = hashPath(buildContextDir);
  const lockHash = lockfilePath && fs.existsSync(lockfilePath)
    ? hashPath(lockfilePath)
    : null;

  const manifest = {
    manifestVersion: WORKER_IMAGE_MANIFEST_VERSION,
    baseImage: baseImage.trim(),
    baseImageDigest: base.digest,
    buildContextHash: contextHash,
    lockfileHash: lockHash,
    builtAt: new Date(now()).toISOString(),
    imageRef,
    // 镜像身份：有 imageRef 时以它的 digest 为准；否则用上下文摘要占位
    imageIdentity: imageRef ?? `context:${contextHash.slice(0, 16)}`,
    // 明确记录：未经验证的镜像不得当作可信
    verified: false,
  };
  manifest.fingerprint = crypto.createHash('sha256')
    .update(canonicalJson(manifest), 'utf8').digest('hex');
  return manifest;
}

/**
 * 校验一个镜像 Manifest 与当前构建上下文是否一致。
 *
 * 用于检测「构建上下文被偷换」。
 */
export function verifyWorkerImageManifest({ manifest, buildContextDir, lockfilePath = null }) {
  const problems = [];

  if (manifest.manifestVersion !== WORKER_IMAGE_MANIFEST_VERSION) {
    problems.push(`manifest 版本不符：${manifest.manifestVersion}`);
  }
  const base = assertBaseImagePinned(manifest.baseImage);
  if (!base.ok) problems.push(`基础镜像不合规：${base.reason}`);

  if (fs.existsSync(buildContextDir)) {
    const actual = hashPath(buildContextDir);
    if (actual !== manifest.buildContextHash) {
      problems.push('构建上下文已变化（Hash 不符）');
    }
  } else {
    problems.push('构建上下文不存在');
  }

  if (manifest.lockfileHash !== null) {
    if (!lockfilePath || !fs.existsSync(lockfilePath)) {
      problems.push('依赖锁文件缺失');
    } else if (hashPath(lockfilePath) !== manifest.lockfileHash) {
      problems.push('依赖锁文件已变化（Hash 不符）');
    }
  }

  // fingerprint 自校验
  const { fingerprint, ...rest } = manifest;
  const recomputed = crypto.createHash('sha256')
    .update(canonicalJson(rest), 'utf8').digest('hex');
  if (recomputed !== fingerprint) {
    problems.push('manifest 指纹不符（内容被修改）');
  }

  return { ok: problems.length === 0, problems };
}

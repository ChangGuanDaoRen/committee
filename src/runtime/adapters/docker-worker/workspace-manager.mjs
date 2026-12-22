// Workspace 管理（POC-09）。
//
// 每个 Run 一个独立 workspace：`<dataDir>/runs/<runId>/workspace`
//
// 硬约束：
//   - 只能访问当前 Run 的 workspace
//   - 不能访问其他 Run（路径前缀校验 + 拒绝穿越）
//   - 有容量上限
//   - 容器结束后由 Parent 收集 Artifact 并校验 Hash

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 默认 workspace 容量上限：64 MB。 */
export const DEFAULT_WORKSPACE_LIMIT_BYTES = 64 * 1024 * 1024;

/** Workspace 错误。 */
export class WorkspaceError extends Error {
  constructor(message, { code = 'WORKSPACE_ERROR', details = null } = {}) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
    this.details = details;
  }
}

export const WORKSPACE_ERROR = Object.freeze({
  INVALID_RUN_ID: 'WORKSPACE_INVALID_RUN_ID',
  PATH_ESCAPE: 'WORKSPACE_PATH_ESCAPE',
  QUOTA_EXCEEDED: 'WORKSPACE_QUOTA_EXCEEDED',
  NOT_FOUND: 'WORKSPACE_NOT_FOUND',
});

/** runId 只允许安全字符（防路径穿越）。 */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * 创建 Workspace Manager。
 *
 * @param {object} options
 * @param {string} options.dataDir Committee 数据目录
 * @param {number} [options.limitBytes]
 */
export function createWorkspaceManager({
  dataDir, limitBytes = DEFAULT_WORKSPACE_LIMIT_BYTES,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') {
    throw new WorkspaceError('必须提供 dataDir', { code: WORKSPACE_ERROR.NOT_FOUND });
  }
  const runsRoot = path.join(path.resolve(dataDir), 'runs');

  function assertRunId(runId) {
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
      throw new WorkspaceError(`非法 runId：${String(runId).slice(0, 40)}`, {
        code: WORKSPACE_ERROR.INVALID_RUN_ID,
      });
    }
    return runId;
  }

  function runDir(runId) {
    assertRunId(runId);
    const dir = path.join(runsRoot, runId);
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(runsRoot + path.sep)) {
      throw new WorkspaceError('runId 路径越界', { code: WORKSPACE_ERROR.PATH_ESCAPE });
    }
    return resolved;
  }

  /** 创建 workspace 目录（幂等）。 */
  function createWorkspace(runId) {
    const dir = path.join(runDir(runId), 'workspace');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 取 workspace 路径（不创建）。 */
  function workspacePath(runId) {
    return path.join(runDir(runId), 'workspace');
  }

  /** 取 artifact 输出目录（容器写这里，Parent 收集后移入 Artifact Store）。 */
  function artifactOutPath(runId) {
    const dir = path.join(runDir(runId), 'artifacts-out');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 计算目录占用字节。 */
  function usageBytes(dir) {
    if (!fs.existsSync(dir)) return 0;
    let total = 0;
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      }
    };
    walk(dir);
    return total;
  }

  /**
   * 检查配额。
   *
   * @returns {{ ok: boolean, usedBytes: number, limitBytes: number }}
   */
  function checkQuota(runId) {
    const used = usageBytes(workspacePath(runId));
    return { ok: used <= limitBytes, usedBytes: used, limitBytes };
  }

  /** 强制检查配额，超出抛错。 */
  function assertQuota(runId) {
    const q = checkQuota(runId);
    if (!q.ok) {
      throw new WorkspaceError(
        `Workspace 超出容量上限（${q.usedBytes} > ${q.limitBytes}）`,
        { code: WORKSPACE_ERROR.QUOTA_EXCEEDED, details: q },
      );
    }
    return q;
  }

  /**
   * 收集容器产出的 Artifact（含 Hash 校验）。
   *
   * 只收集 artifactOutPath 下的常规文件；拒绝符号链接（防止容器借链接读宿主机）。
   */
  function collectArtifacts(runId, { maxBytes = limitBytes } = {}) {
    const outDir = artifactOutPath(runId);
    const collected = [];
    let total = 0;

    const walk = (dir, base) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) continue; // 拒绝符号链接
        if (entry.isDirectory()) { walk(full, rel); continue; }
        if (!entry.isFile()) continue;
        const size = fs.statSync(full).size;
        total += size;
        if (total > maxBytes) {
          throw new WorkspaceError(
            `Artifact 总量超出上限（${total} > ${maxBytes}）`,
            { code: WORKSPACE_ERROR.QUOTA_EXCEEDED },
          );
        }
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        collected.push({ relativePath: rel, absolutePath: full, size, sha256: hash });
      }
    };
    if (fs.existsSync(outDir)) walk(outDir, '');
    return { artifacts: collected, totalBytes: total };
  }

  /** 清理某个 Run 的 workspace（只在 Run 终结后调用）。 */
  function cleanup(runId) {
    const dir = runDir(runId);
    if (!fs.existsSync(dir)) return { removed: false };
    fs.rmSync(dir, { recursive: true, force: true });
    return { removed: true };
  }

  /** 列出所有 Run 目录（Recovery 检查孤儿用）。 */
  function listRunDirs() {
    if (!fs.existsSync(runsRoot)) return [];
    return fs.readdirSync(runsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  }

  return Object.freeze({
    runsRoot,
    limitBytes,
    createWorkspace,
    workspacePath,
    artifactOutPath,
    checkQuota,
    assertQuota,
    collectArtifacts,
    cleanup,
    listRunDirs,
    usageBytes,
  });
}

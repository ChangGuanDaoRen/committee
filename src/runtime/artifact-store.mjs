// Artifact Store（POC-04）。
//
// 只做最小能力：保存 Run 产出的文本/结构化结果，记录哈希，读时校验。
// 不建设完整知识库，不支持任意目录导出，不自动进入正式档案。
//
// 安全要求（逐条对应任务书）：
// - 不允许不可信用户决定任意磁盘文件名 → 文件名由 artifactId 派生，且做白名单校验
// - 防路径穿越 → 拒绝 '..'、绝对路径、控制字符
// - 临时文件后原子 rename
// - 计算 SHA-256，读取时校验
// - 限制文件大小
// - 不覆盖其他 Artifact（artifactId 唯一）
// - 不保存凭据和完整环境变量，不保存完整思维链

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeError, RUNTIME_ERROR } from './contracts.mjs';

export const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024; // 8 MB

/** artifactId 白名单：只允许字母数字、连字符、下划线。 */
const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertSafeArtifactId(artifactId) {
  if (typeof artifactId !== 'string' || !ARTIFACT_ID_PATTERN.test(artifactId)) {
    throw new RuntimeError(
      `artifactId 不合法（只允许字母数字、连字符、下划线，长度 1-128）：${String(artifactId).slice(0, 40)}`,
      { code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: { artifactId } },
    );
  }
  // 双保险：即使正则被绕过，也拒绝路径分隔符与 ..
  if (artifactId.includes('..') || artifactId.includes('/') || artifactId.includes('\\')) {
    throw new RuntimeError('artifactId 不得包含路径分隔符', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  }
}

/**
 * 打开 Artifact Store。
 *
 * @param {object} options
 * @param {string} options.dir 存储根目录
 * @param {object} options.runStore Run Store（用于登记元数据）
 */
export function openArtifactStore({ dir, runStore }) {
  if (typeof dir !== 'string' || dir === '') {
    throw new RuntimeError('Artifact 目录不能为空', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
  }
  fs.mkdirSync(dir, { recursive: true });

  /** 解析并校验最终路径必须落在 dir 内。 */
  function resolveInside(artifactId) {
    assertSafeArtifactId(artifactId);
    const target = path.resolve(dir, `${artifactId}.bin`);
    const rootResolved = path.resolve(dir);
    if (!target.startsWith(rootResolved + path.sep) && target !== rootResolved) {
      throw new RuntimeError('Artifact 路径越界', {
        code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: { artifactId },
      });
    }
    return target;
  }

  /**
   * 保存内容。
   *
   * @param {object} input
   * @param {string} input.runId
   * @param {string} input.kind  result / summary / error / report
   * @param {string} input.mediaType
   * @param {string|Buffer} input.content
   * @param {string} [input.classification='internal']
   */
  function save({ runId, kind, mediaType = 'text/plain', content, classification = 'internal' }) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
    if (buf.length > MAX_ARTIFACT_BYTES) {
      throw new RuntimeError(
        `Artifact 超过上限：${buf.length} > ${MAX_ARTIFACT_BYTES}`,
        { code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: { bytes: buf.length } },
      );
    }
    const artifactId = `art-${crypto.randomBytes(10).toString('hex')}`;
    const target = resolveInside(artifactId);
    if (fs.existsSync(target)) {
      // artifactId 随机生成，理论上不会撞；撞了说明有严重问题，直接拒绝而不是覆盖
      throw new RuntimeError('Artifact 目标已存在，拒绝覆盖', {
        code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: { artifactId },
      });
    }

    // 先写临时文件再原子 rename
    const tmp = `${target}.tmp-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, buf, { flag: 'wx' });
    try {
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      throw new RuntimeError(`Artifact 落盘失败：${error?.message ?? error}`, {
        code: RUNTIME_ERROR.CONTRACT_VIOLATION, cause: error,
      });
    }

    const hash = sha256Buffer(buf);
    const meta = runStore.attachArtifact({
      artifactId,
      runId,
      kind,
      mediaType,
      sha256: hash,
      size: buf.length,
      storageRef: `${artifactId}.bin`,
      classification,
    });
    return meta;
  }

  /**
   * 读取内容并校验哈希。哈希不符视为损坏，抛错而不是返回可疑内容。
   */
  function read(artifactId) {
    const meta = runStore.getArtifact(artifactId);
    if (!meta) {
      throw new RuntimeError(`Artifact 不存在：${artifactId}`, {
        code: RUNTIME_ERROR.RUN_NOT_FOUND, details: { artifactId },
      });
    }
    const target = resolveInside(meta.artifactId);
    if (!fs.existsSync(target)) {
      throw new RuntimeError(`Artifact 文件缺失：${artifactId}`, {
        code: RUNTIME_ERROR.RUN_NOT_FOUND, details: { artifactId },
      });
    }
    const buf = fs.readFileSync(target);
    const actual = sha256Buffer(buf);
    if (actual !== meta.sha256) {
      throw new RuntimeError(
        `Artifact 哈希不匹配：${artifactId}（期望 ${meta.sha256.slice(0, 12)}，实际 ${actual.slice(0, 12)}）`,
        { code: RUNTIME_ERROR.CONTRACT_VIOLATION, details: { artifactId } },
      );
    }
    return { meta, content: buf.toString('utf8') };
  }

  function listByRun(runId) {
    return runStore.listArtifacts(runId);
  }

  return Object.freeze({ dir, save, read, listByRun });
}

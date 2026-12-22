// DPAPI 保护的 KEK 持久化存储（POC-08）。
//
// POC-07 的缺陷：DpapiKeyProvider 只把受保护的 KEK 放在进程内存里。
// 进程一退出，之前加密的 Blob 就再也解不开了 —— 「调用过 DPAPI」不等于
// 「密钥管理已完成」。
//
// 本模块解决持久化：
//   1. KEK 由 DPAPI CurrentUser 保护后写入磁盘
//   2. 文件格式带版本、keyId、创建时间、状态
//   3. 原子写入（tmp + fsync + rename），断电不会留半截文件
//   4. 目录 ACL 收紧到当前用户
//   5. 重启后可重新读取并解包历史 DEK
//   6. 明文 KEK 永不落盘、永不进日志/错误信息
//   7. DPAPI 不可用 / 用户变化 / 文件损坏 → fail-closed
//
// 边界（必须诚实说明）：
// - DPAPI CurrentUser 保护意味着**换 Windows 用户就解不开**。
//   这是设计选择，不是缺陷；跨用户恢复需要另行设计。
// - 文件系统级攻击（同用户下的恶意进程）不在防护范围内。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cryptoError, CRYPTO_ERROR } from './crypto-errors.mjs';
import { KEY_LENGTH_BYTES } from './encryption-contract.mjs';

const execFileAsync = promisify(execFile);

/** 密钥文件格式版本。 */
export const KEK_FILE_VERSION = 1;

/** 密钥状态。 */
export const KEK_STATUS = Object.freeze({
  CURRENT: 'current',
  RETIRED: 'retired',
  COMPROMISED: 'compromised',
});

/** 文件名模式：kek-<keyId>.json */
const KEK_FILE_PATTERN = /^kek-([A-Za-z0-9_-]{1,64})\.json$/;

// ---------------------------------------------------------------------------
// DPAPI 桥（固定脚本，密钥只走 stdin/stdout，绝不拼进命令行）
// ---------------------------------------------------------------------------

const PROTECT_SCRIPT = [
  '-NoProfile', '-NonInteractive', '-Command',
  [
    'Add-Type -AssemblyName System.Security;',
    '$in = [Console]::In.ReadToEnd().Trim();',
    'if ($in.Length -eq 0) { [Console]::Error.Write("EMPTY_INPUT"); exit 2 }',
    '$bytes = [Convert]::FromBase64String($in);',
    '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, "CurrentUser");',
    '[Console]::Out.Write([Convert]::ToBase64String($enc));',
  ].join(' '),
];

const UNPROTECT_SCRIPT = [
  '-NoProfile', '-NonInteractive', '-Command',
  [
    'Add-Type -AssemblyName System.Security;',
    '$in = [Console]::In.ReadToEnd().Trim();',
    'if ($in.Length -eq 0) { [Console]::Error.Write("EMPTY_INPUT"); exit 2 }',
    '$bytes = [Convert]::FromBase64String($in);',
    '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, "CurrentUser");',
    '[Console]::Out.Write([Convert]::ToBase64String($dec));',
  ].join(' '),
];

/**
 * 创建 DPAPI 桥。
 *
 * @param {object} [options]
 * @param {function} [options.exec] 可注入（测试用）
 * @param {string} [options.powershellPath]
 */
export function createDpapiBridge({
  spawnImpl = spawn, powershellPath = 'powershell.exe', timeoutMs = 20000,
} = {}) {
  /**
   * 通过 stdin 传数据、从 stdout 读结果。
   *
   * 不用 execFile 的 `input` 选项：execFile 不支持它，密钥会被静默丢弃。
   * 不把数据拼进命令行：命令行会被其他进程看到。
   */
  function run(script, inputBuf) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(powershellPath, script, {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(cryptoError(
          CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE,
          `无法启动 PowerShell：${String(error?.message ?? error).slice(0, 120)}`,
        ));
        return;
      }

      const outChunks = [];
      const errChunks = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* 已退出 */ }
        reject(cryptoError(
          CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE,
          `DPAPI 调用超时（${timeoutMs}ms）`,
        ));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      child.stdout.on('data', (c) => outChunks.push(c));
      child.stderr.on('data', (c) => errChunks.push(c));

      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(cryptoError(
          CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE,
          `DPAPI 子进程错误：${String(error?.message ?? error).slice(0, 120)}`,
        ));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          const err = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 160);
          reject(cryptoError(
            CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE,
            `DPAPI 退出码 ${code}：${err || '（无错误输出）'}`,
          ));
          return;
        }
        const out = Buffer.concat(outChunks).toString('utf8').trim();
        if (out === '') {
          reject(cryptoError(CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE, 'DPAPI 返回空结果'));
          return;
        }
        resolve(Buffer.from(out, 'base64'));
      });

      child.stdin.on('error', () => { /* 子进程提前退出时的 EPIPE，由 close 处理 */ });
      child.stdin.end(inputBuf.toString('base64'));
    });
  }

  return {
    async protect(plainBuf) { return run(PROTECT_SCRIPT, plainBuf); },
    async unprotect(cipherBuf) { return run(UNPROTECT_SCRIPT, cipherBuf); },
    /** 探测 DPAPI 是否可用（用随机数做一次往返）。 */
    async probe() {
      try {
        const probeBuf = crypto.randomBytes(32);
        const enc = await run(PROTECT_SCRIPT, probeBuf);
        const dec = await run(UNPROTECT_SCRIPT, enc);
        return {
          available: dec.equals(probeBuf),
          reason: dec.equals(probeBuf) ? null : 'DPAPI 往返结果不一致',
        };
      } catch (error) {
        return { available: false, reason: error?.message ?? String(error) };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 目录 ACL
// ---------------------------------------------------------------------------

/**
 * 收紧目录 ACL 到当前用户（Windows）。
 *
 * 用 icacls 关闭继承并只授予当前用户完全控制。失败不算致命（记录证据），
 * 但调用方可以据此决定是否告警。
 */
export async function hardenDirectoryAcl({
  dir, exec = execFileAsync, platform = process.platform,
  username = process.env.USERNAME,
} = {}) {
  if (platform !== 'win32') {
    return { applied: false, reason: `平台 ${platform} 不使用 Windows ACL`, evidence: null };
  }
  if (!username) {
    return { applied: false, reason: '无法确定当前用户名', evidence: null };
  }
  try {
    // /inheritance:r 移除继承；/grant:r 只保留当前用户
    await exec('icacls', [dir, '/inheritance:r', '/grant:r', `${username}:(OI)(CI)F`], {
      timeout: 15000, windowsHide: true, shell: false,
    });
    return { applied: true, reason: null, evidence: `${username}:(OI)(CI)F，继承已移除` };
  } catch (error) {
    return {
      applied: false,
      reason: `icacls 失败：${String(error?.message ?? error).slice(0, 120)}`,
      evidence: null,
    };
  }
}

/** 读取目录 ACL（用于状态报告）。 */
export async function inspectDirectoryAcl({
  dir, exec = execFileAsync, platform = process.platform,
} = {}) {
  if (platform !== 'win32') return { available: false, entries: [] };
  try {
    const { stdout } = await exec('icacls', [dir], { timeout: 15000, windowsHide: true, shell: false });
    return {
      available: true,
      entries: String(stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    };
  } catch {
    return { available: false, entries: [] };
  }
}

// ---------------------------------------------------------------------------
// 持久化 Key Store
// ---------------------------------------------------------------------------

/**
 * 打开持久化 DPAPI 密钥库。
 *
 * @param {object} options
 * @param {string} options.keyDir 密钥目录（Committee 专用）
 * @param {object} [options.bridge]
 * @param {function} [options.now]
 * @param {boolean} [options.hardenAcl=true]
 */
export async function openDpapiKeyStore({
  keyDir, bridge = null, now = () => Date.now(), hardenAcl = true,
} = {}) {
  if (typeof keyDir !== 'string' || keyDir === '') {
    throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, 'keyDir 必填');
  }
  const dpapi = bridge ?? createDpapiBridge();

  fs.mkdirSync(keyDir, { recursive: true });

  /** keyId → { keyId, status, createdAt, retiredAt, kek(Buffer, 内存), protectedKek(Buffer) } */
  const keys = new Map();
  let currentKeyId = null;
  let aclResult = { applied: false, reason: '未执行', evidence: null };

  function fileOf(keyId) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(keyId)) {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, `非法 keyId：${String(keyId).slice(0, 40)}`);
    }
    const target = path.join(keyDir, `kek-${keyId}.json`);
    const resolved = path.resolve(target);
    if (!resolved.startsWith(path.resolve(keyDir) + path.sep)) {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, 'keyId 路径越界');
    }
    return target;
  }

  /** 原子写 JSON：tmp + fsync + rename。 */
  function atomicWriteJson(target, obj) {
    const dir = path.dirname(target);
    const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    const body = `${JSON.stringify(obj, null, 2)}\n`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, body, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, `密钥文件落盘失败：${error?.message ?? error}`);
    }
  }

  /** 序列化一个密钥条目（受保护 KEK 才可落盘）。 */
  function serialize(entry) {
    return {
      version: KEK_FILE_VERSION,
      keyId: entry.keyId,
      algorithm: 'aes-256-gcm',
      keyLengthBytes: KEY_LENGTH_BYTES,
      protection: 'dpapi-currentuser',
      status: entry.status,
      createdAt: new Date(entry.createdAt).toISOString(),
      createdAtMs: entry.createdAt,
      retiredAt: entry.retiredAt === null ? null : new Date(entry.retiredAt).toISOString(),
      protectedKek: entry.protectedKek.toString('base64'),
    };
  }

  /** 从磁盘记录还原（需要 DPAPI 解包）。 */
  async function deserialize(raw) {
    if (!raw || typeof raw !== 'object') {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, '密钥文件不是对象');
    }
    if (raw.version !== KEK_FILE_VERSION) {
      throw cryptoError(
        CRYPTO_ERROR.UNSUPPORTED_VERSION,
        `不支持的密钥文件版本：${raw.version}`,
      );
    }
    if (typeof raw.keyId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.keyId)) {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, '密钥文件缺少合法 keyId');
    }
    if (typeof raw.protectedKek !== 'string' || raw.protectedKek === '') {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, `密钥 ${raw.keyId} 缺少受保护 KEK`);
    }
    if (!Object.values(KEK_STATUS).includes(raw.status)) {
      throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, `密钥 ${raw.keyId} 状态非法：${raw.status}`);
    }
    const protectedKek = Buffer.from(raw.protectedKek, 'base64');
    let kek;
    try {
      kek = await dpapi.unprotect(protectedKek);
    } catch (error) {
      // 换 Windows 用户 / DPAPI 密钥损坏 → 解不开，必须 fail-closed
      throw cryptoError(
        CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE,
        `无法解包密钥 ${raw.keyId}：DPAPI 不可用或不是同一 Windows 用户`,
        { keyId: raw.keyId, cause: String(error?.code ?? '') },
      );
    }
    if (!Buffer.isBuffer(kek) || kek.length !== KEY_LENGTH_BYTES) {
      throw cryptoError(
        CRYPTO_ERROR.INVALID_KEY,
        `密钥 ${raw.keyId} 解包后长度非法（期望 ${KEY_LENGTH_BYTES}）`,
      );
    }
    return {
      keyId: raw.keyId,
      status: raw.status,
      createdAt: Number(raw.createdAtMs ?? Date.parse(raw.createdAt)),
      retiredAt: raw.retiredAt === null ? null : Date.parse(raw.retiredAt),
      kek,
      protectedKek,
    };
  }

  /** 扫描目录，加载全部密钥。 */
  async function loadAll() {
    const entries = fs.readdirSync(keyDir);
    const keyFiles = entries.filter((e) => KEK_FILE_PATTERN.test(e));
    const problems = [];
    for (const name of keyFiles) {
      const full = path.join(keyDir, name);
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(full, 'utf8'));
      } catch (error) {
        problems.push({ file: name, reason: `JSON 解析失败：${error?.message ?? error}` });
        continue;
      }
      try {
        const entry = await deserialize(raw);
        keys.set(entry.keyId, entry);
      } catch (error) {
        problems.push({ file: name, reason: error?.message ?? String(error), code: error?.code });
      }
    }
    // current 优先，其次按创建时间倒序
    const currents = [...keys.values()].filter((k) => k.status === KEK_STATUS.CURRENT);
    if (currents.length > 1) {
      problems.push({
        file: null,
        reason: `存在 ${currents.length} 个 current 密钥，状态不一致`,
      });
    }
    if (currents.length >= 1) {
      currents.sort((a, b) => b.createdAt - a.createdAt);
      currentKeyId = currents[0].keyId;
    } else {
      const all = [...keys.values()].sort((a, b) => b.createdAt - a.createdAt);
      currentKeyId = all.length > 0 ? all[0].keyId : null;
    }
    return problems;
  }

  // 首次打开就收紧 ACL 并加载既有密钥
  if (hardenAcl) {
    aclResult = await hardenDirectoryAcl({ dir: keyDir });
  }
  const loadProblems = await loadAll();

  async function createKey() {
    const keyId = `kek-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    const kek = crypto.randomBytes(KEY_LENGTH_BYTES);
    const protectedKek = await dpapi.protect(kek);
    const entry = {
      keyId, status: KEK_STATUS.CURRENT, createdAt: now(), retiredAt: null, kek, protectedKek,
    };
    atomicWriteJson(fileOf(keyId), serialize(entry));
    // 旧 current 降级为 retired 并落盘
    for (const [id, k] of keys) {
      if (k.status === KEK_STATUS.CURRENT && id !== keyId) {
        k.status = KEK_STATUS.RETIRED;
        k.retiredAt = now();
        atomicWriteJson(fileOf(id), serialize(k));
      }
    }
    keys.set(keyId, entry);
    currentKeyId = keyId;
    return { keyId, createdAt: entry.createdAt, systemProtected: true };
  }

  function requireKey(keyId) {
    const id = keyId ?? currentKeyId;
    if (!id) {
      throw cryptoError(CRYPTO_ERROR.KEY_NOT_FOUND, '密钥库为空，请先 createKey()');
    }
    const entry = keys.get(id);
    if (!entry) {
      throw cryptoError(CRYPTO_ERROR.KEY_NOT_FOUND, `密钥不存在：${id}`, { keyId: id });
    }
    return entry;
  }

  return {
    keyDir,
    aclResult,
    loadProblems,

    createKey,
    currentKeyId: () => currentKeyId,

    /** 用 KEK 包装 DEK。 */
    async wrapKey({ keyId, dek }) {
      const entry = requireKey(keyId);
      if (!Buffer.isBuffer(dek) || dek.length !== KEY_LENGTH_BYTES) {
        throw cryptoError(CRYPTO_ERROR.INVALID_KEY, `dek 必须是 ${KEY_LENGTH_BYTES} 字节`);
      }
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', entry.kek, nonce);
      const wrapped = Buffer.concat([cipher.update(dek), cipher.final()]);
      return {
        keyId: entry.keyId,
        wrapped: Buffer.concat([nonce, cipher.getAuthTag(), wrapped]),
      };
    },

    /** 用 KEK 解包 DEK。 */
    async unwrapKey({ keyId, wrapped }) {
      const entry = requireKey(keyId);
      if (!Buffer.isBuffer(wrapped) || wrapped.length < 28) {
        throw cryptoError(CRYPTO_ERROR.INVALID_FORMAT, 'wrapped DEK 格式非法');
      }
      const nonce = wrapped.subarray(0, 12);
      const tag = wrapped.subarray(12, 28);
      const body = wrapped.subarray(28);
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', entry.kek, nonce);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]);
      } catch {
        throw cryptoError(CRYPTO_ERROR.DECRYPT_FAILED, `DEK 解包失败（密钥 ${entry.keyId}）`, {
          keyId: entry.keyId,
        });
      }
    },

    /** 轮换：新建 current，旧 current 转 retired（仍可解包历史数据）。 */
    async rotateKey() {
      const previous = currentKeyId;
      const created = await createKey();
      return { keyId: created.keyId, previousKeyId: previous };
    },

    async inspectKey(keyId = null) {
      const id = keyId ?? currentKeyId;
      const entry = keys.get(id);
      if (!entry) return null;
      return {
        keyId: entry.keyId,
        status: entry.status,
        createdAt: entry.createdAt,
        retiredAt: entry.retiredAt,
        isCurrent: entry.keyId === currentKeyId,
        systemProtected: true,
        protection: 'dpapi-currentuser',
        // 明确：不返回 KEK
      };
    },

    async listKeys() {
      return [...keys.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((k) => ({
          keyId: k.keyId,
          status: k.status,
          createdAt: k.createdAt,
          retiredAt: k.retiredAt,
          isCurrent: k.keyId === currentKeyId,
        }));
    },

    /** 供测试：丢弃内存中的 KEK，模拟进程重启后重新从磁盘加载。 */
    async __reloadForTests() {
      keys.clear();
      currentKeyId = null;
      return loadAll();
    },

    /** 关闭：清零内存中的 KEK。 */
    close() {
      for (const k of keys.values()) {
        if (Buffer.isBuffer(k.kek)) k.kek.fill(0);
      }
      keys.clear();
      currentKeyId = null;
    },
  };
}

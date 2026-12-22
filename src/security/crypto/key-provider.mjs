// Key Provider（POC-07）。
//
// 统一接口 + 三种实现：
//   - InMemoryKeyProvider：测试专用（testOnly）
//   - LockedKeyProvider：无安全系统密钥提供方时默认锁定
//   - DpapiKeyProvider：Windows 用户 DPAPI 保护（真实实现）
//   - DpapiPersistentKeyProvider：POC-08 起默认，KEK 落盘并跨重启恢复
//
// 硬约束：Test Provider 不得进入 production。
//
// POC-07 缺陷（POC-08 修复）：DpapiKeyProvider 只把 KEK 放在进程内存，
// 进程退出后无法解密已加密的 Blob。持久化实现见 dpapi-key-store.mjs。

import crypto from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cryptoError, CRYPTO_ERROR } from './crypto-errors.mjs';
import { KEY_LENGTH_BYTES, assertKeyLength } from './encryption-contract.mjs';

const execFileAsync = promisify(execFile);

/** Key Provider 必须实现的方法。 */
export const REQUIRED_KEY_PROVIDER_METHODS = Object.freeze([
  'describeCapabilities', 'createKey', 'wrapKey', 'unwrapKey', 'inspectKey',
]);

export function validateKeyProvider(provider) {
  const problems = [];
  if (!provider || typeof provider !== 'object') return { ok: false, problems: ['必须是对象'] };
  for (const m of REQUIRED_KEY_PROVIDER_METHODS) {
    if (typeof provider[m] !== 'function') problems.push(`缺少方法 ${m}`);
  }
  return { ok: problems.length === 0, problems };
}

/** 测试用：内存 KEK。 */
export function createInMemoryKeyProvider({ now = () => Date.now() } = {}) {
  /** keyId → { kek, createdAt, retiredAt } */
  const keys = new Map();
  let currentKeyId = null;
  let counter = 0;

  return {
    providerId: 'inmemory',
    testOnly: true,

    describeCapabilities() {
      return {
        providerId: 'inmemory',
        providerVersion: '1.0.0',
        testOnly: true,
        systemProtected: false,
        supportsRotation: true,
      };
    },

    async createKey() {
      counter += 1;
      const keyId = `kek-mem-${counter}-${crypto.randomBytes(4).toString('hex')}`;
      keys.set(keyId, { kek: crypto.randomBytes(KEY_LENGTH_BYTES), createdAt: now(), retiredAt: null });
      currentKeyId = keyId;
      return { keyId, createdAt: keys.get(keyId).createdAt };
    },

    async wrapKey({ keyId, dek }) {
      assertKeyLength(dek, { label: 'dek' });
      const entry = keys.get(keyId ?? currentKeyId);
      if (!entry) throw cryptoError(CRYPTO_ERROR.KEY_NOT_FOUND, `KEK 不存在：${keyId}`);
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', entry.kek, nonce);
      const wrapped = Buffer.concat([cipher.update(dek), cipher.final()]);
      const tag = cipher.getAuthTag();
      return { keyId: keyId ?? currentKeyId, wrapped: Buffer.concat([nonce, tag, wrapped]) };
    },

    async unwrapKey({ keyId, wrapped }) {
      const entry = keys.get(keyId);
      if (!entry) throw cryptoError(CRYPTO_ERROR.KEY_NOT_FOUND, `KEK 不存在：${keyId}`);
      const nonce = wrapped.subarray(0, 12);
      const tag = wrapped.subarray(12, 28);
      const body = wrapped.subarray(28);
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', entry.kek, nonce);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]);
      } catch (error) {
        throw cryptoError(CRYPTO_ERROR.DECRYPT_FAILED, 'DEK 解包失败（KEK 错误或数据被篡改）', {
          keyId,
        });
      }
    },

    async rotateKey({ newKeyId = null } = {}) {
      counter += 1;
      const keyId = newKeyId ?? `kek-mem-${counter}-${crypto.randomBytes(4).toString('hex')}`;
      keys.set(keyId, { kek: crypto.randomBytes(KEY_LENGTH_BYTES), createdAt: now(), retiredAt: null });
      const previous = currentKeyId;
      currentKeyId = keyId;
      return { keyId, previousKeyId: previous };
    },

    async inspectKey(keyId = null) {
      const id = keyId ?? currentKeyId;
      const entry = keys.get(id);
      if (!entry) return null;
      return {
        keyId: id,
        createdAt: entry.createdAt,
        retiredAt: entry.retiredAt,
        isCurrent: id === currentKeyId,
      };
    },

    async listKeys() {
      return [...keys.entries()].map(([keyId, e]) => ({
        keyId, createdAt: e.createdAt, isCurrent: keyId === currentKeyId,
      }));
    },

    currentKeyId: () => currentKeyId,
  };
}

/** 无安全密钥提供方时的默认实现：永远拒绝。 */
export function createLockedKeyProvider({ reason = '未配置安全系统密钥提供方' } = {}) {
  const deny = () => {
    throw cryptoError(
      CRYPTO_ERROR.KEY_PROVIDER_LOCKED,
      `密钥提供方已锁定：${reason}`,
    );
  };
  return {
    providerId: 'locked',
    testOnly: false,
    describeCapabilities() {
      return {
        providerId: 'locked',
        providerVersion: '1.0.0',
        testOnly: false,
        systemProtected: false,
        supportsRotation: false,
        locked: true,
        reason,
      };
    },
    async createKey() { return deny(); },
    async wrapKey() { return deny(); },
    async unwrapKey() { return deny(); },
    async rotateKey() { return deny(); },
    async inspectKey() { return null; },
    async listKeys() { return []; },
  };
}

/**
 * Windows 用户 DPAPI Key Provider（POC-07）。
 *
 * 用固定 PowerShell 脚本 + 标准输入传递密钥，不拼接用户输入到命令里。
 * 如果系统不支持或调用失败，fail-closed。
 */
export function createDpapiKeyProvider({
  exec = execFileAsync, powershellPath = 'powershell.exe',
  keyStoreDir = null, now = () => Date.now(),
} = {}) {
  /** 内存中的 KEK 缓存（进程生命周期内） */
  const cache = new Map();
  let currentKeyId = null;
  let counter = 0;

  // 固定脚本：从 stdin 读 base64 明文，用 DPAPI 加密后 base64 输出到 stdout
  const PROTECT_SCRIPT = [
    '-NoProfile', '-NonInteractive', '-Command',
    [
      'Add-Type -AssemblyName System.Security;',
      '$in = [Console]::In.ReadToEnd().Trim();',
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
      '$bytes = [Convert]::FromBase64String($in);',
      '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, "CurrentUser");',
      '[Console]::Out.Write([Convert]::ToBase64String($dec));',
    ].join(' '),
  ];

  /** 用 DPAPI 保护一段数据。 */
  async function protect(plainBuf) {
    try {
      const { stdout } = await exec(powershellPath, PROTECT_SCRIPT, {
        timeout: 20000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        input: plainBuf.toString('base64'),
      });
      const out = String(stdout ?? '').trim();
      if (out === '') throw new Error('DPAPI 返回空');
      return Buffer.from(out, 'base64');
    } catch (error) {
      throw cryptoError(
        CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE,
        `DPAPI Protect 失败：${String(error?.message ?? error).slice(0, 120)}`,
      );
    }
  }

  async function unprotect(cipherBuf) {
    try {
      const { stdout } = await exec(powershellPath, UNPROTECT_SCRIPT, {
        timeout: 20000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        input: cipherBuf.toString('base64'),
      });
      const out = String(stdout ?? '').trim();
      if (out === '') throw new Error('DPAPI 返回空');
      return Buffer.from(out, 'base64');
    } catch (error) {
      throw cryptoError(
        CRYPTO_ERROR.KEY_PROVIDER_UNAVAILABLE,
        `DPAPI Unprotect 失败：${String(error?.message ?? error).slice(0, 120)}`,
      );
    }
  }

  return {
    providerId: 'dpapi',
    testOnly: false,

    describeCapabilities() {
      return {
        providerId: 'dpapi',
        providerVersion: '1.0.0',
        testOnly: false,
        systemProtected: true,
        supportsRotation: true,
        platform: 'windows',
      };
    },

    async createKey() {
      counter += 1;
      const keyId = `kek-dpapi-${counter}-${crypto.randomBytes(4).toString('hex')}`;
      const kek = crypto.randomBytes(KEY_LENGTH_BYTES);
      // 用 DPAPI 保护后存入内存（真实实现应持久化到受保护文件）
      const protectedKek = await protect(kek);
      cache.set(keyId, { kek, protectedKek, createdAt: now() });
      currentKeyId = keyId;
      return { keyId, createdAt: cache.get(keyId).createdAt, systemProtected: true };
    },

    async wrapKey({ keyId, dek }) {
      assertKeyLength(dek, { label: 'dek' });
      const id = keyId ?? currentKeyId;
      const entry = cache.get(id);
      if (!entry) throw cryptoError(CRYPTO_ERROR.KEY_NOT_FOUND, `KEK 不存在：${id}`);
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', entry.kek, nonce);
      const wrapped = Buffer.concat([cipher.update(dek), cipher.final()]);
      return { keyId: id, wrapped: Buffer.concat([nonce, cipher.getAuthTag(), wrapped]) };
    },

    async unwrapKey({ keyId, wrapped }) {
      const entry = cache.get(keyId);
      if (!entry) throw cryptoError(CRYPTO_ERROR.KEY_NOT_FOUND, `KEK 不存在：${keyId}`);
      const nonce = wrapped.subarray(0, 12);
      const tag = wrapped.subarray(12, 28);
      const body = wrapped.subarray(28);
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', entry.kek, nonce);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]);
      } catch {
        throw cryptoError(CRYPTO_ERROR.DECRYPT_FAILED, 'DEK 解包失败', { keyId });
      }
    },

    async rotateKey() {
      const previous = currentKeyId;
      counter += 1;
      const keyId = `kek-dpapi-${counter}-${crypto.randomBytes(4).toString('hex')}`;
      const kek = crypto.randomBytes(KEY_LENGTH_BYTES);
      const protectedKek = await protect(kek);
      cache.set(keyId, { kek, protectedKek, createdAt: now() });
      currentKeyId = keyId;
      return { keyId, previousKeyId: previous };
    },

    async inspectKey(keyId = null) {
      const id = keyId ?? currentKeyId;
      const e = cache.get(id);
      if (!e) return null;
      return { keyId: id, createdAt: e.createdAt, isCurrent: id === currentKeyId, systemProtected: true };
    },

    async listKeys() {
      return [...cache.entries()].map(([keyId, e]) => ({
        keyId, createdAt: e.createdAt, isCurrent: keyId === currentKeyId,
      }));
    },

    currentKeyId: () => currentKeyId,
    __unprotectForTests: unprotect,
    __protectForTests: protect,
  };
}

/**
 * 按平台选择默认 Key Provider（同步版，仅内存）。
 *
 * @deprecated POC-08 起请用 `openDefaultKeyProvider()`：它在 Windows 上
 * 返回**持久化**的 DPAPI Provider，进程重启后仍能解密历史数据。
 * 保留本函数是为了兼容 POC-07 的调用点与测试。
 */
export function createDefaultKeyProvider({ platform = process.platform } = {}) {
  if (platform === 'win32') {
    return createDpapiKeyProvider();
  }
  return createLockedKeyProvider({ reason: `平台 ${platform} 无安全系统密钥提供方` });
}

/**
 * 按平台打开默认 Key Provider（异步，POC-08）。
 *
 * Windows：持久化 DPAPI Key Store（KEK 落盘，跨重启可恢复）。
 * 其它平台：Locked（没有可靠系统密钥提供方）。
 *
 * 若 DPAPI 不可用，返回的 store 会带 `unavailable` 证据，
 * 调用方必须据此 fail-closed，不能假定密钥可用。
 *
 * @param {object} [options]
 * @param {string} [options.keyDir] 密钥目录（默认在 dataDir 下）
 * @param {string} [options.dataDir] 数据目录（keyDir 缺省时用它）
 * @param {string} [options.platform]
 */
export async function openDefaultKeyProvider({
  keyDir = null, dataDir = null, platform = process.platform,
  bridge = null, now = () => Date.now(),
} = {}) {
  if (platform !== 'win32') {
    const locked = createLockedKeyProvider({
      reason: `平台 ${platform} 无安全系统密钥提供方`,
    });
    return Object.assign(locked, {
      persistent: false,
      unavailable: { available: false, reason: `平台 ${platform} 不支持 DPAPI` },
    });
  }

  const resolvedKeyDir = keyDir ?? (dataDir ? path.join(dataDir, 'keys') : null);
  if (!resolvedKeyDir) {
    const locked = createLockedKeyProvider({
      reason: '未指定密钥目录（keyDir / dataDir 均缺失）',
    });
    return Object.assign(locked, {
      persistent: false,
      unavailable: { available: false, reason: '缺少密钥目录配置' },
    });
  }

  const { openDpapiKeyStore } = await import('./dpapi-key-store.mjs');
  const store = await openDpapiKeyStore({ keyDir: resolvedKeyDir, bridge, now });

  // 有密钥文件但全部解不开 → 不能假装可用
  const hasKeys = (await store.listKeys()).length > 0;
  if (!hasKeys && store.loadProblems.length > 0) {
    return Object.assign(store, {
      persistent: true,
      providerId: 'dpapi-persistent',
      testOnly: false,
      unavailable: {
        available: false,
        reason: `密钥目录中 ${store.loadProblems.length} 个密钥无法加载（DPAPI 不可用或用户变化）`,
        problems: store.loadProblems,
      },
      describeCapabilities() {
        return {
          providerId: 'dpapi-persistent',
          providerVersion: '1.0.0',
          testOnly: false,
          systemProtected: true,
          supportsRotation: true,
          persistent: true,
          platform: 'windows',
          keyCount: 0,
          loadProblems: store.loadProblems.length,
        };
      },
    });
  }

  return Object.assign(store, {
    persistent: true,
    providerId: 'dpapi-persistent',
    testOnly: false,
    unavailable: { available: true, reason: null },
    describeCapabilities() {
      return {
        providerId: 'dpapi-persistent',
        providerVersion: '1.0.0',
        testOnly: false,
        systemProtected: true,
        supportsRotation: true,
        persistent: true,
        platform: 'windows',
        keyCount: null, // 异步填充由调用方读 listKeys()
        loadProblems: store.loadProblems.length,
      };
    },
  });
}

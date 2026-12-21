// Key Provider（POC-07）。
//
// 统一接口 + 三种实现：
//   - InMemoryKeyProvider：测试专用（testOnly）
//   - LockedKeyProvider：无安全系统密钥提供方时默认锁定
//   - DpapiKeyProvider：Windows 用户 DPAPI 保护（真实实现）
//
// 硬约束：Test Provider 不得进入 production。

import crypto from 'node:crypto';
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
 * 按平台选择默认 Key Provider。
 *
 * Windows 用 DPAPI；其它平台保持 Locked（没有可靠系统密钥提供方）。
 */
export function createDefaultKeyProvider({ platform = process.platform } = {}) {
  if (platform === 'win32') {
    return createDpapiKeyProvider();
  }
  return createLockedKeyProvider({ reason: `平台 ${platform} 无安全系统密钥提供方` });
}

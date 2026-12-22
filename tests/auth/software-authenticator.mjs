// 最小软件认证器（POC-08 测试用）。
//
// 用 Node 内置 crypto 生成**真实**的 WebAuthn 注册与断言对象，
// 让 @simplewebauthn/server 的真实验证代码路径被执行。
//
// 这不是 Mock 掉验证逻辑：clientDataJSON、attestationObject、authData、
// COSE 公钥、ES256 签名全部按规范生成，服务端用真实算法校验。
//
// 边界：只用于测试。它不是浏览器，不产生 attestation 链（fmt='none'）。

import crypto from 'node:crypto';

// ---------------------------------------------------------------------------
// 最小 CBOR 编码器（只覆盖本文件需要的类型）
// ---------------------------------------------------------------------------

function cborHead(majorType, value) {
  const mt = majorType << 5;
  if (value < 24) return Buffer.from([mt | value]);
  if (value < 0x100) return Buffer.from([mt | 24, value]);
  if (value < 0x10000) {
    const b = Buffer.alloc(3); b[0] = mt | 25; b.writeUInt16BE(value, 1); return b;
  }
  if (value < 0x100000000) {
    const b = Buffer.alloc(5); b[0] = mt | 26; b.writeUInt32BE(value, 1); return b;
  }
  const b = Buffer.alloc(9); b[0] = mt | 27; b.writeBigUInt64BE(BigInt(value), 1); return b;
}

export function cborEncode(value) {
  if (value === null) return Buffer.from([0xf6]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === false) return Buffer.from([0xf4]);
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      if (value >= 0) return cborHead(0, value);
      return cborHead(1, -1 - value);
    }
    const b = Buffer.alloc(9); b[0] = 0xfb; b.writeDoubleBE(value, 1); return b;
  }
  if (typeof value === 'string') {
    const body = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, body.length), body]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const body = Buffer.from(value);
    return Buffer.concat([cborHead(2, body.length), body]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([cborHead(4, value.length), ...value.map(cborEncode)]);
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    const parts = [cborHead(5, entries.length)];
    for (const [k, v] of entries) {
      const key = /^-?\d+$/.test(k) ? Number(k) : k;
      parts.push(cborEncode(key), cborEncode(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error(`CBOR 不支持的类型：${typeof value}`);
}

// ---------------------------------------------------------------------------
// 软件认证器
// ---------------------------------------------------------------------------

const FLAG_UP = 0x01; // user present
const FLAG_UV = 0x04; // user verified
const FLAG_AT = 0x40; // attested credential data included

/**
 * 创建一个软件认证器。
 *
 * @param {object} options
 * @param {string} options.rpId
 * @param {string} options.origin
 */
export function createSoftwareAuthenticator({ rpId, origin }) {
  // ES256 密钥对（P-256）
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');

  const credentialIdBuf = crypto.randomBytes(32);
  const credentialId = credentialIdBuf.toString('base64url');
  const aaguid = Buffer.alloc(16); // 全零 = 无 attestation

  let signCount = 0;

  const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();

  /** COSE_Key（ES256） */
  function cosePublicKey() {
    return cborEncode({
      1: 2,      // kty: EC2
      3: -7,     // alg: ES256
      '-1': 1,   // crv: P-256
      '-2': x,
      '-3': y,
    });
  }

  /** 构造 authData。 */
  function buildAuthData({ includeAttestedCredential, flags }) {
    const parts = [rpIdHash, Buffer.from([flags])];
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(signCount, 0);
    parts.push(counterBuf);
    if (includeAttestedCredential) {
      const credIdLen = Buffer.alloc(2);
      credIdLen.writeUInt16BE(credentialIdBuf.length, 0);
      parts.push(aaguid, credIdLen, credentialIdBuf, cosePublicKey());
    }
    return Buffer.concat(parts);
  }

  function clientData({ type, challenge }) {
    return Buffer.from(JSON.stringify({
      type,
      challenge,
      origin,
      crossOrigin: false,
    }), 'utf8');
  }

  /**
   * 生成注册响应。
   *
   * @param {string} challenge base64url
   */
  function createRegistrationResponse({ challenge, userVerified = true }) {
    const flags = FLAG_UP | FLAG_AT | (userVerified ? FLAG_UV : 0);
    const authData = buildAuthData({ includeAttestedCredential: true, flags });
    const cdj = clientData({ type: 'webauthn.create', challenge });

    const attestationObject = cborEncode({
      fmt: 'none',
      attStmt: {},
      authData,
    });

    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: cdj.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
      // 供测试断言用
      __authData: authData,
      __clientDataJSON: cdj,
    };
  }

  /**
   * 生成认证（断言）响应。
   */
  function createAuthenticationResponse({ challenge, userVerified = true, counterIncrement = 1 }) {
    signCount += counterIncrement;
    const flags = FLAG_UP | (userVerified ? FLAG_UV : 0);
    const authData = buildAuthData({ includeAttestedCredential: false, flags });
    const cdj = clientData({ type: 'webauthn.get', challenge });

    const clientDataHash = crypto.createHash('sha256').update(cdj).digest();
    const signedData = Buffer.concat([authData, clientDataHash]);
    const signature = crypto.sign('sha256', signedData, {
      key: privateKey, dsaEncoding: 'der',
    });

    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: cdj.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
        userHandle: Buffer.from('user-root', 'utf8').toString('base64url'),
      },
    };
  }

  return {
    rpId,
    origin,
    credentialId,
    createRegistrationResponse,
    createAuthenticationResponse,
    getSignCount: () => signCount,
    /** 篡改签名（用于负向测试）。 */
    tamperSignature(response) {
      const sig = Buffer.from(response.response.signature, 'base64url');
      sig[0] ^= 0xff;
      return {
        ...response,
        response: { ...response.response, signature: sig.toString('base64url') },
      };
    },
  };
}

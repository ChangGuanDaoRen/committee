// Run Proof 与 Runtime Invocation Context（POC-04）。
//
// Run Proof 的作用边界必须说清楚：
// - 它只证明「这个子进程属于这个 Run」。
// - 它**不代表**组织授权，不能绕过 Tool Gateway。
// - Parent 只保存 hash，不保存明文；明文只交给对应 Worker。
// - 一次性、短期、随 Run 结束失效。

import crypto from 'node:crypto';
import { RuntimeError, RUNTIME_ERROR, assertCleanInvocationContext } from './contracts.mjs';

export const RUN_PROOF_TTL_MS = 30 * 60 * 1000;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Run Proof 管理器。
 *
 * 保存 runId → { proofHash, expiresAtMs, workerId }，从不保存明文。
 */
export function createRunProofStore({ now = () => Date.now(), ttlMs = RUN_PROOF_TTL_MS } = {}) {
  /** runId → { proofHash, expiresAtMs, workerId, consumed } */
  const proofs = new Map();

  /**
   * 为一个 Run 签发 proof。返回明文（只交给 Worker）与 hash（Parent 保存）。
   */
  function issue(runId, { workerId = null } = {}) {
    if (typeof runId !== 'string' || runId === '') {
      throw new RuntimeError('runId 必须是非空字符串', { code: RUNTIME_ERROR.CONTRACT_VIOLATION });
    }
    const plain = crypto.randomBytes(32).toString('base64url');
    const record = {
      runId,
      proofHash: sha256(plain),
      expiresAtMs: now() + ttlMs,
      workerId,
      consumed: false,
    };
    proofs.set(runId, record);
    return { proof: plain, proofHash: record.proofHash, expiresAtMs: record.expiresAtMs };
  }

  /**
   * 校验 proof 是否属于该 Run 且仍有效。
   * 使用时间恒定比较，避免侧信道。
   */
  function verify(runId, plain) {
    const record = proofs.get(runId);
    if (!record) {
      throw new RuntimeError(`Run ${runId} 没有有效 Proof`, {
        code: RUNTIME_ERROR.PROOF_INVALID, details: { runId },
      });
    }
    if (typeof plain !== 'string' || plain === '') {
      throw new RuntimeError('缺少 Run Proof', { code: RUNTIME_ERROR.PROOF_INVALID, details: { runId } });
    }
    if (now() >= record.expiresAtMs) {
      proofs.delete(runId);
      throw new RuntimeError(`Run Proof 已过期：${runId}`, {
        code: RUNTIME_ERROR.PROOF_INVALID, details: { runId, reason: 'expired' },
      });
    }
    const provided = Buffer.from(sha256(plain), 'hex');
    const expected = Buffer.from(record.proofHash, 'hex');
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      throw new RuntimeError(`Run Proof 不匹配：${runId}`, {
        code: RUNTIME_ERROR.PROOF_INVALID, details: { runId, reason: 'mismatch' },
      });
    }
    return record;
  }

  /** 绑定 Worker 实例（启动握手后调用）。 */
  function bindWorker(runId, workerId) {
    const record = proofs.get(runId);
    if (!record) {
      throw new RuntimeError(`Run ${runId} 没有有效 Proof`, { code: RUNTIME_ERROR.PROOF_INVALID });
    }
    record.workerId = workerId;
    return record;
  }

  /** Run 结束/取消/撤销后使 Proof 失效。 */
  function revoke(runId) {
    return proofs.delete(runId);
  }

  function has(runId) {
    const record = proofs.get(runId);
    if (!record) return false;
    if (now() >= record.expiresAtMs) { proofs.delete(runId); return false; }
    return true;
  }

  return Object.freeze({ issue, verify, bindWorker, revoke, has, ttlMs });
}

/**
 * 创建 Runtime Invocation Context。
 *
 * 这些字段全部来自 Parent 的可信数据，Adapter/Runtime 不能决定它们。
 */
export function createInvocationContext({
  runId,
  principalId,
  membershipId,
  committeeId,
  mandateIds,
  organizationRevision,
  policyVersion,
  adapterId,
  requestFingerprint,
  ttlMs = RUN_PROOF_TTL_MS,
  now = () => Date.now(),
}) {
  const context = {
    runId,
    principalId,
    membershipId,
    committeeId,
    mandateIds: [...(mandateIds ?? [])],
    organizationRevision,
    policyVersion,
    adapterId,
    requestFingerprint,
    issuedAt: new Date(now()).toISOString(),
    expiresAt: new Date(now() + ttlMs).toISOString(),
  };
  // 运行时检查：不能把底层事实域或凭据塞进 Adapter 参数
  assertCleanInvocationContext(context);
  return Object.freeze(context);
}

// 审批服务（POC-03）。
//
// 审批不是授权：它只确认「这一次、这组参数、这条授权链」的具体操作。
// - 没有 Mandate，即使批准也拒绝（由组织门禁负责）。
// - 参数/工具版本/授权链/组织版本任一变化，审批失效。
// - 每张票据只能消费一次。
// - 短有效期（默认 5 分钟）。
//
// 本阶段用 TestApprovalProvider 模拟人工审批；生产模式没有真实审批提供方时不得自动批准。

import crypto from 'node:crypto';
import { authError, AUTH_ERROR } from '../authorization/errors.mjs';

export const APPROVAL_TTL_MS = 5 * 60 * 1000;

const TICKETS = new WeakSet();

function sealTicket(ticket) {
  const sealed = Object.freeze(ticket);
  TICKETS.add(sealed);
  return sealed;
}

export function isSealedTicket(ticket) {
  return TICKETS.has(ticket);
}

/**
 * 创建审批服务。
 *
 * @param {object} options
 * @param {function} options.now
 * @param {number} [options.ttlMs]
 */
export function createApprovalService({ now = () => Date.now(), ttlMs = APPROVAL_TTL_MS } = {}) {
  /** approvalId → { ticket, consumed, revoked } */
  const approvals = new Map();

  /**
   * 请求审批：生成一张绑定精确指纹的票据（pending）。
   * 真正的「人批准」由 provider 完成；这里只负责票据生命周期。
   */
  function requestApproval({
    fingerprint, organizationRevision, policyVersion, toolId, toolVersion, riskLevel, invocationId,
    subjectPrincipalId, mandateIds,
  }) {
    const approvalId = `apr-${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = now();
    const ticket = sealTicket({
      approvalId,
      fingerprint,
      organizationRevision,
      policyVersion,
      toolId,
      toolVersion,
      riskLevel,
      invocationId,
      subjectPrincipalId,
      mandateIds: [...(mandateIds ?? [])].sort(),
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + ttlMs).toISOString(),
      expiresAtMs: createdAt + ttlMs,
      status: 'pending',
    });
    approvals.set(approvalId, { ticket, consumed: false, revoked: false, approvedAt: null });
    return ticket;
  }

  /** 由审批提供方调用：把 pending 票据标记为 approved。 */
  function approve(approvalId, { approverId = 'test-approver' } = {}) {
    const record = approvals.get(approvalId);
    if (!record) throw authError(AUTH_ERROR.POLICY_DENIED, `审批票据不存在：${approvalId}`);
    if (record.consumed) throw authError(AUTH_ERROR.POLICY_DENIED, `审批已消费：${approvalId}`);
    if (record.revoked) throw authError(AUTH_ERROR.POLICY_DENIED, `审批已失效：${approvalId}`);
    if (now() >= record.ticket.expiresAtMs) {
      throw authError(AUTH_ERROR.POLICY_DENIED, `审批已过期：${approvalId}`);
    }
    record.approvedAt = new Date(now()).toISOString();
    record.approverId = approverId;
    return { ...record.ticket, status: 'approved' };
  }

  function reject(approvalId) {
    const record = approvals.get(approvalId);
    if (!record) throw authError(AUTH_ERROR.POLICY_DENIED, `审批票据不存在：${approvalId}`);
    record.revoked = true;
    return true;
  }

  /**
   * 校验并消费审批。
   * 任何不一致都拒绝，且不消费（消费只在完全匹配后发生）。
   */
  function consumeApproval(approvalId, expected) {
    const record = approvals.get(approvalId);
    if (!record) {
      throw authError(AUTH_ERROR.POLICY_DENIED, `审批票据不存在：${approvalId}`);
    }
    if (record.consumed) {
      throw authError(AUTH_ERROR.POLICY_DENIED, `审批票据已被消费：${approvalId}`);
    }
    if (record.revoked) {
      throw authError(AUTH_ERROR.POLICY_DENIED, `审批票据已失效：${approvalId}`);
    }
    if (!record.approvedAt) {
      throw authError(AUTH_ERROR.POLICY_DENIED, `审批尚未批准：${approvalId}`);
    }
    if (now() >= record.ticket.expiresAtMs) {
      throw authError(AUTH_ERROR.POLICY_DENIED, `审批已过期：${approvalId}`);
    }

    const t = record.ticket;
    if (expected.fingerprint !== undefined && t.fingerprint !== expected.fingerprint) {
      throw authError(AUTH_ERROR.POLICY_DENIED, '审批指纹与当前请求不匹配（参数或授权链已变化）');
    }
    if (expected.organizationRevision !== undefined && t.organizationRevision !== expected.organizationRevision) {
      throw authError(AUTH_ERROR.POLICY_DENIED, '组织版本已变化，待审批票据失效');
    }
    if (expected.policyVersion !== undefined && t.policyVersion !== expected.policyVersion) {
      throw authError(AUTH_ERROR.POLICY_DENIED, '策略版本已变化，审批失效');
    }
    if (expected.toolId !== undefined && t.toolId !== expected.toolId) {
      throw authError(AUTH_ERROR.POLICY_DENIED, '工具已变化，审批失效');
    }
    if (expected.toolVersion !== undefined && t.toolVersion !== expected.toolVersion) {
      throw authError(AUTH_ERROR.POLICY_DENIED, '工具版本已变化，审批失效');
    }
    if (expected.invocationId !== undefined && t.invocationId !== expected.invocationId) {
      throw authError(AUTH_ERROR.POLICY_DENIED, '调用 ID 不匹配，审批不可跨调用复用');
    }

    record.consumed = true;
    record.consumedAt = new Date(now()).toISOString();
    return { ...t, status: 'consumed' };
  }

  /** 组织版本变化时批量失效待处理审批。 */
  function invalidateForRevision(newRevision) {
    let count = 0;
    for (const record of approvals.values()) {
      if (record.consumed || record.revoked) continue;
      if (record.ticket.organizationRevision !== newRevision) {
        record.revoked = true;
        count += 1;
      }
    }
    return count;
  }

  function getApproval(approvalId) {
    const record = approvals.get(approvalId);
    if (!record) return null;
    return { ...record.ticket, status: record.consumed ? 'consumed' : (record.revoked ? 'revoked' : (record.approvedAt ? 'approved' : 'pending')) };
  }

  function listApprovals() {
    return [...approvals.values()].map((r) => ({
      ...r.ticket,
      status: r.consumed ? 'consumed' : (r.revoked ? 'revoked' : (r.approvedAt ? 'approved' : 'pending')),
    }));
  }

  return Object.freeze({
    requestApproval,
    approve,
    reject,
    consumeApproval,
    invalidateForRevision,
    getApproval,
    listApprovals,
    ttlMs,
    /** 测试用：把票据强制标记为已过期。生产代码不要调用。 */
    __expireForTests(approvalId) {
      const record = approvals.get(approvalId);
      if (!record) return null;
      record.ticket = Object.freeze({ ...record.ticket, expiresAtMs: 0 });
      return record.ticket;
    },
  });
}

/**
 * 测试用审批提供方：显式批准。
 * 生产模式没有真实提供方时，不得自动批准——Gateway 会因为没有 approved 票据而停在 pending。
 */
export function createTestApprovalProvider({ service, approverId = 'test-approver' } = {}) {
  return Object.freeze({
    providerId: 'test-approval',
    mode: 'test_only',
    testOnly: true,
    approve(approvalId) {
      return service.approve(approvalId, { approverId });
    },
    reject(approvalId) {
      return service.reject(approvalId);
    },
  });
}

/** 生产默认：无审批提供方，永远不自动批准。 */
export function createUnavailableApprovalProvider() {
  return Object.freeze({
    providerId: 'unavailable',
    mode: 'production_locked',
    testOnly: false,
    approve() {
      throw authError(AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED, '未配置真实审批提供方，不得自动批准');
    },
    reject() {
      throw authError(AUTH_ERROR.AUTHENTICATOR_PRODUCTION_LOCKED, '未配置真实审批提供方');
    },
  });
}

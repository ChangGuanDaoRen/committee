// Tool Gateway（POC-03）。
//
// 唯一允许「真正执行工具」的入口。执行条件严格为：
//   organizationDecision.outcome === 'allow'
//   && technicalDecision.outcome === 'allow'
//   && requiredApprovalIsValid
//
// 任一不满足都不调用 Adapter。
//
// 并发线性化点：在「最终授权检查通过」之后、「执行开始」之前，
// 写入 ExecutionStarted 记录作为唯一的 invocation 接受点。
// 一旦 started，之后发生的撤销不抹掉历史，但后续操作立即失效。

import crypto from 'node:crypto';
import { authError, AUTH_ERROR } from '../authorization/errors.mjs';
import { assertTrustedActorContext, actorRefOf } from '../authorization/actor-context.mjs';
import { evaluateOrganizationPolicy } from '../authorization/policy-evaluator.mjs';
import { evaluateTechnicalPolicy } from './technical-policy-gate.mjs';
import { requestFingerprintOf } from '../authorization/policy-evaluator.mjs';

export const PERMIT_TTL_MS = 30 * 1000;

const PERMITS = new WeakSet();

/**
 * 创建 Tool Gateway。
 *
 * @param {object} deps
 * @param {object} deps.store Org Store
 * @param {object} deps.registry 工具注册表
 * @param {object} deps.approvals 审批服务
 * @param {object} deps.journal Tool Execution Journal
 * @param {function} deps.assertContext
 * @param {function} deps.now
 */
export function createToolGateway({
  store, registry, approvals, journal,
  assertContext = assertTrustedActorContext,
  now = () => Date.now(),
  adapter = null,
}) {
  /** invocationId → { fingerprint, status, result } 用于幂等与重放判定 */
  const invocations = new Map();

  /** 当前生效的 adapter（可被测试替换，用于统计真实调用）。 */
  let activeAdapter = adapter;

  /** Permit 有效期。测试可改为 0 以验证过期路径。 */
  let permitTtlMs = PERMIT_TTL_MS;

  function journalEvent(invocationId, eventType, payload) {
    return journal.appendEvent({ invocationId, eventType, payload });
  }

  /**
   * 请求执行一次工具调用。
   *
   * @param {object} input
   * @param {object} input.actorContext
   * @param {string} input.invocationId
   * @param {string} input.toolId
   * @param {string} [input.toolVersion]
   * @param {object} input.args
   * @param {object} [input.resource]
   * @param {string} [input.riskLevel]
   * @param {number} [input.timeoutMs]
   * @param {string} [input.approvalId] 若已获得审批，传入票据 ID
   */
  async function invoke(input) {
    const {
      actorContext, invocationId, toolId, toolVersion, args = {}, resource = null,
      riskLevel, timeoutMs, approvalId = null,
    } = input ?? {};

    if (typeof invocationId !== 'string' || invocationId === '') {
      throw authError(AUTH_ERROR.POLICY_DENIED, 'invocationId 必填');
    }

    // 1) 身份
    const context = assertContext(actorContext, { now: now() });
    const principalId = context.principalId;

    const tool = registry.get(toolId);
    const action = tool?.action ?? null;
    const fingerprint = requestFingerprintOf({
      principalId, membershipId: null, action, toolId, toolVersion: toolVersion ?? tool?.version,
      args, resource, riskLevel, dataDomains: resource?.dataDomains,
    });

    // 2) 幂等：同 invocationId
    const existing = invocations.get(invocationId) ?? journal.getInvocation(invocationId);
    if (existing) {
      const priorFingerprint = existing.requestFingerprint ?? existing.fingerprint ?? null;
      if (priorFingerprint && priorFingerprint !== fingerprint) {
        // 不同指纹复用同一 ID：拒绝，不执行
        journalEvent(invocationId, 'InvocationDenied', {
          principalId, action, toolId, requestFingerprint: fingerprint,
          reasonCodes: ['INVOCATION_ID_CONFLICT'],
        });
        return {
          outcome: 'denied',
          reasonCodes: ['INVOCATION_ID_CONFLICT'],
          invocationId,
          executed: false,
        };
      }
      // 同指纹：返回既有结果，不重复执行
      if (existing.status === 'succeeded' && priorFingerprint === fingerprint) {
        return {
          outcome: 'succeeded',
          invocationId,
          executed: false,
          replay: true,
          result: existing.result,
        };
      }
      if (existing.status === 'denied' || existing.status === 'rejected') {
        return {
          outcome: existing.status,
          invocationId,
          executed: false,
          replay: true,
          reasonCodes: [existing.errorCode ?? 'DENIED'],
        };
      }
      if (existing.status === 'approval_pending') {
        // 若本次带了 approvalId，说明是「审批后重试」，必须继续走完整流程
        // 而不是直接返回 pending —— 否则审批永远无法被消费。
        if (!approvalId) {
          return {
            outcome: 'approval_pending',
            invocationId,
            executed: false,
            replay: true,
            approvalId: existing.approvalId,
          };
        }
      }
      if (existing.status === 'started') {
        // 已开始但结果未知：不重试（避免重复副作用）
        return {
          outcome: 'started',
          outcomeUnknown: true,
          invocationId,
          executed: false,
          replay: true,
          note: '执行已开始但结果未落定，不自动重试',
        };
      }
      if (existing.status === 'outcome_unknown') {
        return {
          outcome: 'outcome_unknown',
          outcomeUnknown: true,
          invocationId,
          executed: false,
          replay: true,
          reasonCodes: [existing.errorCode ?? 'EXECUTION_OUTCOME_UNKNOWN'],
          note: '副作用结果未知，禁止自动重试',
        };
      }
    }

    // 3) 记录收到
    const snapshot0 = store.readSnapshot();
    journalEvent(invocationId, 'InvocationReceived', {
      principalId,
      action,
      toolId,
      toolVersion: toolVersion ?? tool?.version ?? null,
      riskLevel: riskLevel ?? tool?.riskLevel ?? null,
      requestFingerprint: fingerprint,
      organizationRevision: snapshot0.revision,
      // 此刻尚未评估授权，mandateIds 先留空；组织门禁通过后会补一条
      mandateIds: [],
    });

    // 4) 组织门禁
    const orgDecision = evaluateOrganizationPolicy(snapshot0, {
      actorContext: context, action, resource, toolId, riskLevel,
    }, { now: now() });

    if (orgDecision.outcome !== 'allow') {
      journalEvent(invocationId, 'InvocationDenied', {
        principalId, action, toolId, requestFingerprint: fingerprint,
        reasonCodes: orgDecision.reasonCodes, stage: 'organization',
      });
      invocations.set(invocationId, { fingerprint, status: 'denied' });
      return {
        outcome: 'denied',
        stage: 'organization',
        reasonCodes: orgDecision.reasonCodes,
        invocationId,
        executed: false,
      };
    }

    // 4.1) 组织授权已通过：把命中的 Mandate 记入日志，便于审计追溯
    if (orgDecision.mandateIds && orgDecision.mandateIds.length > 0) {
      journalEvent(invocationId, 'InvocationReceived', {
        principalId,
        action,
        toolId,
        toolVersion: toolVersion ?? tool?.version ?? null,
        riskLevel: riskLevel ?? tool?.riskLevel ?? null,
        requestFingerprint: fingerprint,
        organizationRevision: snapshot0.revision,
        mandateIds: [...orgDecision.mandateIds],
        note: 'mandates-attached',
      });
    }

    // 5) 技术门禁
    const techDecision = evaluateTechnicalPolicy({
      registry, toolId, toolVersion, args, resource, action, riskLevel, timeoutMs,
    });

    if (techDecision.outcome !== 'allow') {
      journalEvent(invocationId, 'InvocationDenied', {
        principalId, action, toolId, requestFingerprint: fingerprint,
        reasonCodes: techDecision.reasonCodes, stage: 'technical',
      });
      invocations.set(invocationId, { fingerprint, status: 'denied' });
      return {
        outcome: 'denied',
        stage: 'technical',
        reasonCodes: techDecision.reasonCodes,
        invocationId,
        executed: false,
      };
    }

    // 6) 审批
    const needsApproval = techDecision.approval === 'required';
    let consumedApproval = null;

    if (needsApproval) {
      if (!approvalId) {
        // 需要审批但没给票据：创建待审批票据，停在 pending
        const ticket = approvals.requestApproval({
          fingerprint,
          organizationRevision: snapshot0.revision,
          policyVersion: orgDecision.policyVersion,
          toolId,
          toolVersion: techDecision.tool.version,
          riskLevel: techDecision.tool.riskLevel,
          invocationId,
          subjectPrincipalId: principalId,
          mandateIds: orgDecision.mandateIds,
        });
        journalEvent(invocationId, 'ApprovalRequested', {
          principalId, action, toolId, requestFingerprint: fingerprint,
          approvalId: ticket.approvalId,
        });
        invocations.set(invocationId, { fingerprint, status: 'approval_pending', approvalId: ticket.approvalId });
        return {
          outcome: 'approval_pending',
          invocationId,
          executed: false,
          approvalId: ticket.approvalId,
        };
      }

      // 给了票据：严格校验并消费（任何不一致都拒绝）
      try {
        consumedApproval = approvals.consumeApproval(approvalId, {
          fingerprint,
          organizationRevision: snapshot0.revision,
          policyVersion: orgDecision.policyVersion,
          toolId,
          toolVersion: techDecision.tool.version,
          invocationId,
        });
      } catch (error) {
        journalEvent(invocationId, 'InvocationDenied', {
          principalId, action, toolId, requestFingerprint: fingerprint,
          reasonCodes: ['APPROVAL_INVALID'], stage: 'approval',
          message: String(error?.message ?? error),
        });
        invocations.set(invocationId, { fingerprint, status: 'denied' });
        return {
          outcome: 'denied',
          stage: 'approval',
          reasonCodes: ['APPROVAL_INVALID'],
          invocationId,
          executed: false,
        };
      }
      journalEvent(invocationId, 'ApprovalGranted', {
        principalId, action, toolId, approvalId,
      });
    }

    // 7) 签发 Permit（内部，不可由调用方构造）
    const permitId = `prm-${crypto.randomBytes(8).toString('hex')}`;
    const permit = Object.freeze({
      permitId,
      invocationId,
      principalId,
      action,
      toolId,
      toolVersion: techDecision.tool.version,
      fingerprint,
      mandateIds: [...orgDecision.mandateIds].sort(),
      issuedAtMs: now(),
      expiresAtMs: now() + permitTtlMs,
    });
    PERMITS.add(permit);
    journalEvent(invocationId, 'PermitIssued', { permitId });

    // 8) 消费 Permit（原子，执行前）
    if (!PERMITS.has(permit)) {
      journalEvent(invocationId, 'InvocationDenied', {
        principalId, action, toolId, reasonCodes: ['PERMIT_INVALID'], stage: 'permit',
      });
      return { outcome: 'denied', stage: 'permit', reasonCodes: ['PERMIT_INVALID'], invocationId, executed: false };
    }
    if (now() >= permit.expiresAtMs) {
      journalEvent(invocationId, 'InvocationDenied', {
        principalId, action, toolId, reasonCodes: ['PERMIT_EXPIRED'], stage: 'permit',
      });
      return { outcome: 'denied', stage: 'permit', reasonCodes: ['PERMIT_EXPIRED'], invocationId, executed: false };
    }
    PERMITS.delete(permit); // 一次性
    journalEvent(invocationId, 'PermitConsumed', { permitId });

    // 9) 线性化点：写 ExecutionStarted
    journalEvent(invocationId, 'ExecutionStarted', {
      principalId, action, toolId, requestFingerprint: fingerprint, permitId,
    });
    invocations.set(invocationId, { fingerprint, status: 'started' });

    // 10) 执行
    try {
      const handler = activeAdapter
        ? activeAdapter(toolId)
        : (techDecision.tool && registry.get(toolId)?.handler);
      if (typeof handler !== 'function') {
        throw new Error('工具没有可执行实现');
      }
      const result = await handler({ args, resource, context, invocationId });
      journalEvent(invocationId, 'ExecutionSucceeded', { result });
      invocations.set(invocationId, { fingerprint, status: 'succeeded', result });
      return {
        outcome: 'succeeded',
        invocationId,
        executed: true,
        result,
        approvalConsumed: Boolean(consumedApproval),
      };
    } catch (error) {
      // 区分「已开始但明确失败」与「副作用结果无法确认」：
      // 只有错误显式声明 outcomeUnknown 或连接中断/结果未知类错误码才判 UNKNOWN；
      // 普通工具内部异常仍按 failed 记录（如 GW14）。
      const errorCode = error?.code ?? 'EXECUTION_FAILED';
      const uncertain = error?.outcomeUnknown === true || [
        'TOOL_OUTCOME_UNKNOWN', 'EXECUTION_OUTCOME_UNKNOWN', 'INVOCATION_OUTCOME_UNKNOWN',
        'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'CONNECTION_LOST', 'SOCKET_HANG_UP',
      ].includes(errorCode);
      journalEvent(invocationId, uncertain ? 'ExecutionOutcomeUnknown' : 'ExecutionFailed', {
        errorCode,
        message: String(error?.message ?? error),
        ...(uncertain ? { outcomeUnknown: true } : {}),
      });
      invocations.set(invocationId, { fingerprint, status: uncertain ? 'outcome_unknown' : 'failed' });
      return {
        outcome: uncertain ? 'outcome_unknown' : 'failed',
        outcomeUnknown: uncertain,
        invocationId,
        executed: true,
        errorCode,
      };
    }
  }

  /** 审批票据被拒后，把对应 invocation 标记为 rejected。 */
  function markApprovalRejected(invocationId, approvalId) {
    journalEvent(invocationId, 'ApprovalRejected', { approvalId });
    const existing = invocations.get(invocationId);
    if (existing) invocations.set(invocationId, { ...existing, status: 'rejected' });
  }

  return Object.freeze({
    invoke,
    markApprovalRejected,
    __invocationsForTests: () => new Map(invocations),
    /** 测试用：替换 Adapter，统计真实调用次数。生产代码不要调用。 */
    __setAdapterForTests(fn) { activeAdapter = fn; },
    /** 测试用：调整 Permit 有效期（毫秒）。生产代码不要调用。 */
    __setPermitTtlForTests(ms) { permitTtlMs = ms; },
  });
}

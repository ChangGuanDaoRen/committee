// Organization Policy Evaluator（POC-03）。
//
// 硬约束：
// - 默认拒绝：任何一步无法确认就拒绝，不 fail-open。
// - 纯函数：只读快照，不写库、不调用工具、不读系统时间以外的东西。
// - 确定性：相同快照 + 相同 now + 相同请求 → 相同决策。
// - 不按角色名/scope 标签放行：只认 Mandate 事实。
//
// 本文件不做身份认证（那是 Authenticator 的事），也不做技术门禁（那是 Technical Gate 的事）。

import crypto from 'node:crypto';
import { authError, AUTH_ERROR } from './errors.mjs';
import { ACTION_CATALOG_VERSION, isKnownAction, isSystemGuardedAction, actionDomain } from './action-catalog.mjs';
import { parseMandate, assertMandateChainValid, riskRank } from '../domain/mandate-invariants.mjs';

export const POLICY_VERSION = `poc-03-org-policy-v1@${ACTION_CATALOG_VERSION}`;

/** 决策结果构造。 */
function decision({ outcome, reasonCodes, subjectPrincipalId, action, resource, revision, mandateIds, now, fingerprint, details }) {
  return Object.freeze({
    decisionId: `dec-${crypto.randomBytes(8).toString('hex')}`,
    outcome,
    reasonCodes: Object.freeze([...reasonCodes]),
    subjectPrincipalId,
    action,
    resource,
    organizationRevision: revision,
    policyVersion: POLICY_VERSION,
    mandateIds: Object.freeze([...mandateIds]),
    evaluatedAt: new Date(now).toISOString(),
    requestFingerprint: fingerprint,
    details: details ?? null,
  });
}

/** 请求指纹：决定「这两次请求是不是同一件事」。 */
export function requestFingerprintOf({ principalId, membershipId, action, toolId, toolVersion, args, resource, riskLevel, dataDomains }) {
  const canonical = JSON.stringify({
    principalId: principalId ?? null,
    membershipId: membershipId ?? null,
    action: action ?? null,
    toolId: toolId ?? null,
    toolVersion: toolVersion ?? null,
    args: args ?? null,
    resource: resource ?? null,
    riskLevel: riskLevel ?? null,
    dataDomains: [...(dataDomains ?? [])].sort(),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** 资源范围匹配：三个维度都要满足；空数组视为「该维度不限制」。 */
/**
 * 判断请求资源是否落在授权的 resourceScope 内。
 *
 * 关键：fail-closed。授权声明了 resourceTypes / resourceIds / dataDomains 后，
 * 请求方**必须**提供对应字段才能证明匹配。此前实现用 `resource.type !== undefined`
 * 作为前置条件，导致传 `resource = null` 或 `{}` 时所有检查被跳过，
 * 授权范围形同虚设（实测可绕过 resourceIds 白名单访问任意资源）。
 */
/**
 * 数据域匹配（所有 action 域都适用）。
 *
 * 规则：
 * - 授权未声明 dataDomains → 不施加约束
 * - 授权声明了 dataDomains → 请求必须显式提供 dataDomains 且是子集
 *
 * 与 resourceMatches 一样是 fail-closed：缺字段视为无法证明，拒绝。
 */
function dataDomainsMatch(scope, resource) {
  const allowed = scope.dataDomains ?? [];
  if (allowed.length === 0) return true;
  if (!resource || typeof resource !== 'object') return false;
  const requested = resource.dataDomains;
  if (!Array.isArray(requested) || requested.length === 0) return false;
  return requested.every((d) => allowed.includes(d));
}

function resourceMatches(scope, resource) {
  const types = scope.resourceTypes ?? [];
  const ids = scope.resourceIds ?? [];
  const domains = scope.dataDomains ?? [];

  // 授权没有声明任何资源范围 → 不施加额外约束
  if (types.length === 0 && ids.length === 0 && domains.length === 0) return true;

  // 声明了范围但请求没给资源 → 无法证明匹配 → 拒绝
  if (!resource || typeof resource !== 'object') return false;

  if (types.length > 0) {
    if (typeof resource.type !== 'string' || !types.includes(resource.type)) return false;
  }
  if (ids.length > 0) {
    if (typeof resource.id !== 'string' || !ids.includes(resource.id)) return false;
  }
  if (domains.length > 0) {
    // 请求必须显式声明数据域，且每个域都在授权范围内
    if (!Array.isArray(resource.dataDomains)) return false;
    if (!resource.dataDomains.every((d) => domains.includes(d))) return false;
  }
  return true;
}

/**
 * 评估组织授权。
 *
 * @param {object} snapshot store.readSnapshot() 的结果
 * @param {object} request { actorContext, principalId, action, resource, toolId, riskLevel, membershipId }
 * @param {object} options { now }
 * @returns 决策对象（不抛异常；内部错误也转成 deny）
 */
export function evaluateOrganizationPolicy(snapshot, request, { now = Date.now() } = {}) {
  const {
    actorContext, action, resource = null, toolId = null, riskLevel = null, membershipId = null,
  } = request ?? {};
  const principalId = actorContext?.principalId ?? null;
  const fingerprint = requestFingerprintOf({
    principalId, membershipId, action, toolId, toolVersion: null, args: null, resource, riskLevel,
    dataDomains: resource?.dataDomains,
  });

  const deny = (codes, details) => decision({
    outcome: 'deny',
    reasonCodes: codes,
    subjectPrincipalId: principalId,
    action,
    resource,
    revision: snapshot?.revision ?? null,
    mandateIds: [],
    now,
    fingerprint,
    details,
  });

  try {
    // 1) 系统保护动作优先判定：它们不在普通 action 目录里，
    //    必须先于「未知 action」检查，否则会得到 UNKNOWN_ACTION 这种含糊理由。
    //    本阶段一律拒绝（根保留事项不由工程实现者定义）。
    if (isSystemGuardedAction(action)) return deny([AUTH_ERROR.SYSTEM_GUARDED_ACTION]);

    // 2) 未知 action：拒绝
    if (!isKnownAction(action)) return deny([AUTH_ERROR.UNKNOWN_ACTION]);

    // 3) 上下文缺失/不可信由门禁负责，这里只做防御性检查
    if (!actorContext || typeof actorContext !== 'object' || typeof principalId !== 'string' || principalId === '') {
      return deny([AUTH_ERROR.ACTOR_CONTEXT_REQUIRED]);
    }

    const principals = new Map(snapshot.principals.map((p) => [p.principal_id, p]));
    const committees = new Map(snapshot.committees.map((c) => [c.committee_id, c]));
    const memberships = new Map(snapshot.memberships.map((m) => [m.membership_id, m]));
    const assignments = new Map(snapshot.roleAssignments.map((a) => [a.role_assignment_id, a]));

    // 4) Principal 必须存在
    if (!principals.has(principalId)) return deny([AUTH_ERROR.PRINCIPAL_MISSING]);

    // 5) 找出该 Principal 的有效 Mandate
    const mandates = snapshot.mandates.map(parseMandate);
    const candidateIds = [];
    const failures = [];
    const matchedMandateIds = [];

    for (const mandate of mandates) {
      if (mandate.granteePrincipalId !== principalId) continue;
      if (mandate.status !== 'active') continue;
      candidateIds.push(mandate.mandateId);

      // 5.1 action 覆盖
      if (!mandate.actions.includes(action)) {
        failures.push([mandate.mandateId, AUTH_ERROR.MANDATE_ACTION_NOT_COVERED]);
        continue;
      }
      // 5.2 工具覆盖
      //
      // 工具域动作：必须显式列出 toolId（空 toolIds 等于一个工具都不许）。
      //
      // POC-10 补强：非工具域动作若**经由工具入口**发起（例如知识工具，
      // 其 action 是 knowledge.* 而不是 tool.*），授权里一旦声明了 toolIds，
      // 同样必须覆盖该 toolId。否则「授权一个 action」会变成「授权该 action
      // 下的所有工具」，与 Mandate 的最小授权语义冲突。
      // toolIds 为空时对非工具域不加约束（保持既有组织/治理动作的行为）。
      const domain = actionDomain(action);
      if (domain === 'tool') {
        if (!toolId || !mandate.toolIds.includes(toolId)) {
          failures.push([mandate.mandateId, AUTH_ERROR.MANDATE_TOOL_NOT_COVERED]);
          continue;
        }
      } else if (toolId && Array.isArray(mandate.toolIds) && mandate.toolIds.length > 0
        && !mandate.toolIds.includes(toolId)) {
        failures.push([mandate.mandateId, AUTH_ERROR.MANDATE_TOOL_NOT_COVERED]);
        continue;
      }
      // 5.3 资源覆盖
      //
      // 分两个维度，避免 POC-03 那个「授权了工具资源就不能管理组织」的荒谬结果：
      //   - resourceTypes / resourceIds：只约束 tool 与 runtime 动作
      //     （它们的资源是「哪个业务资源 / 哪个 adapter」）
      //   - dataDomains：**所有域都约束**（POC-07 补强）
      //     数据域是敏感度维度，组织/治理/知识读取同样要按数据域匹配。
      const scopeBound = domain === 'tool' || domain === 'runtime';
      if (scopeBound && !resourceMatches(mandate.resourceScope, resource)) {
        failures.push([mandate.mandateId, AUTH_ERROR.MANDATE_RESOURCE_NOT_COVERED]);
        continue;
      }
      if (!dataDomainsMatch(mandate.resourceScope, resource)) {
        failures.push([mandate.mandateId, AUTH_ERROR.MANDATE_RESOURCE_NOT_COVERED]);
        continue;
      }
      // 5.4 风险上限
      if (riskLevel !== null && riskRank(riskLevel) > riskRank(mandate.constraints.maxRisk)) {
        failures.push([mandate.mandateId, AUTH_ERROR.POLICY_CONSTRAINT_UNKNOWN]);
        continue;
      }
      // 5.5 成员关系仍有效
      const membership = memberships.get(mandate.membershipId);
      if (!membership || membership.status !== 'active') {
        failures.push([mandate.mandateId, AUTH_ERROR.MEMBERSHIP_INACTIVE]);
        continue;
      }
      // 5.6 委员会 active
      const committee = committees.get(mandate.committeeId);
      if (!committee || committee.status !== 'active') {
        failures.push([mandate.mandateId, AUTH_ERROR.COMMITTEE_INACTIVE]);
        continue;
      }
      // 5.7 依据的职务仍有效
      if (mandate.basisRoleAssignmentId) {
        const ra = assignments.get(mandate.basisRoleAssignmentId);
        if (!ra || ra.status !== 'active') {
          failures.push([mandate.mandateId, AUTH_ERROR.ROLE_ASSIGNMENT_INACTIVE]);
          continue;
        }
      }
      // 5.8 整条链有效（含过期、父链撤销）
      const row = snapshot.mandates.find((m) => m.mandate_id === mandate.mandateId);
      try {
        assertMandateChainValid(snapshot, row, { now });
      } catch (error) {
        failures.push([mandate.mandateId, error.code ?? AUTH_ERROR.MANDATE_CHAIN_INVALID]);
        continue;
      }

      // 全部通过：收集（多 Mandate 可形成并集；任一命中即允许）
      matchedMandateIds.push(mandate.mandateId);
    }

    if (matchedMandateIds.length > 0) {
      return decision({
        outcome: 'allow',
        reasonCodes: ['ALLOW_MANDATE_MATCH'],
        subjectPrincipalId: principalId,
        action,
        resource,
        revision: snapshot.revision,
        mandateIds: matchedMandateIds,
        now,
        fingerprint,
      });
    }

    if (candidateIds.length === 0) {
      return deny([AUTH_ERROR.MANDATE_NOT_FOUND], { note: '该主体没有任何 active Mandate' });
    }
    // 有候选但全部不满足：返回最后一个失败原因（稳定可测）
    const lastCode = failures.length > 0 ? failures[failures.length - 1][1] : AUTH_ERROR.POLICY_DENIED;
    return deny([lastCode], { candidateMandates: candidateIds });
  } catch (error) {
    // 评估异常绝不 fail-open
    return deny([AUTH_ERROR.POLICY_EVALUATION_FAILED], { message: String(error?.message ?? error) });
  }
}

export { resourceMatches };

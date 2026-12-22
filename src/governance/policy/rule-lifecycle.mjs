// 治理规则生命周期与激活门禁（POC-08）。
//
// 生命周期：
//   draft → candidate → validated → approved → activation_pending → active
//   任意状态 → suspended → retired
//
// 硬约束（不可由实现者决定）：
//   - **不自行制定任何正式治理制度**：法定人数、通过门槛、弃权、平票、
//     秘密投票、代理投票、主席特权、Root 保留事项、规则修改权限，
//     全部属于用户决定。
//   - 即使 Root 已注册，也不能自动激活规则。
//   - 没有用户明确批准时，正式激活一律返回 GOVERNANCE_ACTIVATION_LOCKED。

import crypto from 'node:crypto';
import { canonicalJson } from '../../persistence/canonical-json.mjs';
import { govError, GOV_ERROR } from '../governance-errors.mjs';

/** 规则生命周期状态。 */
export const RULE_LIFECYCLE = Object.freeze({
  DRAFT: 'draft',
  CANDIDATE: 'candidate',
  VALIDATED: 'validated',
  APPROVED: 'approved',
  ACTIVATION_PENDING: 'activation_pending',
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  RETIRED: 'retired',
});

/** 合法状态转移表。 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  draft: ['candidate', 'retired'],
  candidate: ['validated', 'draft', 'retired'],
  validated: ['approved', 'candidate', 'retired'],
  approved: ['activation_pending', 'validated', 'retired'],
  activation_pending: ['active', 'approved', 'retired'],
  active: ['suspended', 'retired'],
  suspended: ['active', 'retired'],
  retired: [],
});

/** 规则指纹（覆盖内容性字段）。 */
export function ruleFingerprint(rule) {
  return crypto.createHash('sha256').update(canonicalJson({
    ruleId: rule.ruleId,
    version: rule.version,
    scope: rule.scope,
    quorum: rule.quorum ?? null,
    threshold: rule.threshold ?? null,
    abstention: rule.abstention ?? null,
    tieBreak: rule.tieBreak ?? null,
    secretBallot: rule.secretBallot ?? null,
    proxyVoting: rule.proxyVoting ?? null,
    chairPowers: rule.chairPowers ?? null,
    effectiveFrom: rule.effectiveFrom ?? null,
    expiresAt: rule.expiresAt ?? null,
  }), 'utf8').digest('hex');
}

/**
 * 创建规则生命周期管理器。
 *
 * @param {object} options
 * @param {boolean} [options.userApprovedActivation=false] 用户是否已批准正式激活
 * @param {function} [options.now]
 */
export function createRuleLifecycleManager({
  userApprovedActivation = false, now = () => Date.now(),
} = {}) {
  /** ruleId → { versions: Map<version, record>, currentVersion } */
  const rules = new Map();
  /** ruleId → 激活记录 */
  const activations = new Map();

  function requireRule(ruleId) {
    const entry = rules.get(ruleId);
    if (!entry) {
      throw govError(
        GOV_ERROR.RULE_NOT_FOUND,
        `规则不存在：${ruleId}`,
      );
    }
    return entry;
  }

  function requireVersion(ruleId, version) {
    const entry = requireRule(ruleId);
    const record = entry.versions.get(version);
    if (!record) {
      throw govError(
        GOV_ERROR.RULE_NOT_FOUND,
        `规则版本不存在：${ruleId}@${version}`,
      );
    }
    return record;
  }

  /**
   * 注册一条新规则（draft）。
   */
  function register({ rule, createdBy }) {
    if (!rule || typeof rule.ruleId !== 'string' || rule.ruleId === '') {
      throw govError(GOV_ERROR.INVALID_INPUT, 'rule.ruleId 必填');
    }
    if (typeof createdBy !== 'string' || createdBy === '') {
      throw govError(GOV_ERROR.INVALID_INPUT, 'createdBy 必填');
    }
    const version = Number(rule.version ?? 1);
    if (!Number.isInteger(version) || version < 1) {
      throw govError(GOV_ERROR.INVALID_INPUT, 'version 必须是正整数');
    }

    if (!rules.has(rule.ruleId)) {
      rules.set(rule.ruleId, { versions: new Map(), currentVersion: null });
    }
    const entry = rules.get(rule.ruleId);
    if (entry.versions.has(version)) {
      throw govError(
        GOV_ERROR.RULE_DUPLICATE,
        `规则版本已存在：${rule.ruleId}@${version}`,
      );
    }

    const record = {
      ruleId: rule.ruleId,
      version,
      scope: rule.scope ?? 'committee',
      // 制度性参数原样保存；**不由本实现填充默认值**
      quorum: rule.quorum ?? null,
      threshold: rule.threshold ?? null,
      abstention: rule.abstention ?? null,
      tieBreak: rule.tieBreak ?? null,
      secretBallot: rule.secretBallot ?? null,
      proxyVoting: rule.proxyVoting ?? null,
      chairPowers: rule.chairPowers ?? null,
      effectiveFrom: rule.effectiveFrom ?? null,
      expiresAt: rule.expiresAt ?? null,
      status: RULE_LIFECYCLE.DRAFT,
      createdBy,
      createdAt: new Date(now()).toISOString(),
      approvedBy: null,
      approvedAt: null,
      approvalEvidence: null,
      changeReason: rule.changeReason ?? '',
      previousVersion: rule.previousVersion ?? null,
      history: [{
        from: null, to: RULE_LIFECYCLE.DRAFT, at: new Date(now()).toISOString(), by: createdBy,
      }],
    };
    record.fingerprint = ruleFingerprint(record);

    entry.versions.set(version, record);
    entry.currentVersion = version;
    return Object.freeze({ ...record });
  }

  /**
   * 状态转移（严格校验）。
   */
  function transition({ ruleId, version, to, by, reason = '', evidence = null }) {
    const record = requireVersion(ruleId, version);
    const from = record.status;
    const allowed = ALLOWED_TRANSITIONS[from] ?? [];
    if (!allowed.includes(to)) {
      throw govError(
        GOV_ERROR.RULE_INVALID_TRANSITION,
        `非法状态转移：${from} → ${to}（允许：${allowed.join(', ') || '无'}）`,
        { from, to },
      );
    }
    if (typeof by !== 'string' || by === '') {
      throw govError(GOV_ERROR.INVALID_INPUT, 'by 必填');
    }

    // 指纹必须与内容一致：内容被改过就不允许继续流转
    const actualFingerprint = ruleFingerprint(record);
    if (actualFingerprint !== record.fingerprint) {
      throw govError(
        GOV_ERROR.RULE_TAMPERED,
        `规则内容已被修改（指纹不符），必须重新注册`,
        { expected: record.fingerprint.slice(0, 16), actual: actualFingerprint.slice(0, 16) },
      );
    }

    const updated = {
      ...record,
      status: to,
      history: [...record.history, {
        from, to, at: new Date(now()).toISOString(), by, reason: String(reason).slice(0, 300),
      }],
    };
    if (to === RULE_LIFECYCLE.APPROVED) {
      updated.approvedBy = by;
      updated.approvedAt = new Date(now()).toISOString();
      updated.approvalEvidence = evidence;
    }
    rules.get(ruleId).versions.set(version, updated);
    return Object.freeze({ ...updated });
  }

  /**
   * 激活门禁。
   *
   * 必须全部通过才允许 active；且必须 `userApprovedActivation === true`。
   */
  function activationGate({ ruleId, version, allRules = null } = {}) {
    // allRules 未显式提供时，必须用本管理器自己的全量规则做冲突检查。
    // 若在这里默认 null 并跳过检查，调用方漏传就会静默放行冲突规则（fail-open）。
    const rulesForConflictCheck = allRules === null ? listAll() : allRules;
    const record = requireVersion(ruleId, version);
    const problems = [];

    // 1) 状态必须是 activation_pending
    if (record.status !== RULE_LIFECYCLE.ACTIVATION_PENDING) {
      problems.push(`状态不是 activation_pending（实际 ${record.status}）`);
    }

    // 2) 指纹一致
    if (ruleFingerprint(record) !== record.fingerprint) {
      problems.push('规则内容已被修改（指纹不符）');
    }

    // 3) 必须有审批证据
    if (!record.approvedBy || !record.approvedAt) {
      problems.push('缺少审批人/审批时间');
    }

    // 4) 制度性参数必须由用户提供，不能为空
    //    本实现不填充默认值；缺任何一项都不允许激活。
    const requiredInstitutional = [
      ['quorum', '法定人数'],
      ['threshold', '通过门槛'],
      ['abstention', '弃权处理'],
      ['tieBreak', '平票规则'],
    ];
    for (const [field, label] of requiredInstitutional) {
      if (record[field] === null || record[field] === undefined) {
        problems.push(`缺少制度性参数：${label}（必须由用户决定，实现不得代填）`);
      }
    }

    // 5) 依赖规则必须存在（previousVersion 若声明则必须存在）
    if (record.previousVersion !== null) {
      const entry = rules.get(ruleId);
      if (!entry?.versions.has(record.previousVersion)) {
        problems.push(`依赖的前一版本不存在：${ruleId}@${record.previousVersion}`);
      }
    }

    // 6) 不允许冲突规则（同名规则已有其它 active 版本）
    if (Array.isArray(rulesForConflictCheck)) {
      const conflicts = rulesForConflictCheck.filter((r) => r.ruleId === ruleId
        && r.version !== version
        && r.status === RULE_LIFECYCLE.ACTIVE);
      if (conflicts.length > 0) {
        problems.push(`存在冲突的 active 版本：${conflicts.map((c) => c.version).join(', ')}`);
      }
    }

    // 7) 用户是否已批准正式激活（这是最外层门禁）
    if (!userApprovedActivation) {
      return {
        allowed: false,
        code: GOV_ERROR.ACTIVATION_LOCKED,
        problems,
        lockedReason: 'GOVERNANCE_ACTIVATION_LOCKED：用户尚未批准正式治理制度；'
          + '本实现不代为决定法定人数、通过门槛、弃权与平票规则',
      };
    }

    if (problems.length > 0) {
      return {
        allowed: false,
        code: GOV_ERROR.ACTIVATION_GATE_FAILED,
        problems,
        lockedReason: null,
      };
    }

    return { allowed: true, code: null, problems: [], lockedReason: null };
  }

  /**
   * 尝试激活。门禁不通过则抛错。
   */
  function activate({ ruleId, version, by, evidence = null } = {}) {
    const record = requireVersion(ruleId, version);
    const gate = activationGate({
      ruleId, version, allRules: listAll(),
    });
    if (!gate.allowed) {
      throw govError(
        gate.code,
        gate.lockedReason ?? `激活门禁未通过：${gate.problems.join('；')}`,
        { problems: gate.problems },
      );
    }
    const activated = transition({
      ruleId, version, to: RULE_LIFECYCLE.ACTIVE, by, reason: 'activation gate passed', evidence,
    });
    activations.set(`${ruleId}@${version}`, {
      ruleId, version, activatedBy: by,
      activatedAt: new Date(now()).toISOString(),
      evidence,
    });
    return activated;
  }

  function listAll() {
    const out = [];
    for (const entry of rules.values()) {
      for (const record of entry.versions.values()) out.push({ ...record });
    }
    return out.sort((a, b) => (a.ruleId === b.ruleId
      ? a.version - b.version
      : a.ruleId.localeCompare(b.ruleId)));
  }

  function listActive() {
    return listAll().filter((r) => r.status === RULE_LIFECYCLE.ACTIVE);
  }

  function getRule(ruleId, version = null) {
    const entry = requireRule(ruleId);
    const v = version ?? entry.currentVersion;
    return Object.freeze({ ...requireVersion(ruleId, v) });
  }

  return Object.freeze({
    userApprovedActivation,
    register, transition, activationGate, activate,
    listAll, listActive, getRule,
    /** 正式激活规则数（本阶段恒为 0，除非用户显式批准）。 */
    activeCount: () => listActive().length,

    /**
     * 仅供测试：直接篡改内部记录（不改指纹），用于验证指纹校验真实生效。
     * 生产代码不要调用。
     */
    __tamperForTests(ruleId, version, patch) {
      const entry = rules.get(ruleId);
      if (!entry?.versions.has(version)) throw new Error('规则版本不存在');
      const record = entry.versions.get(version);
      entry.versions.set(version, { ...record, ...patch });
    },
  });
}

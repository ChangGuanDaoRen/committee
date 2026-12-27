// 固定 Action Catalog（POC-03）。
//
// 为什么必须是固定目录而不是动态表达式：
// - 权限判断的对象集合必须可枚举、可审计、可版本化。
// - 任意表达式（Rego/CEL/JS）会把「谁能做什么」变成「谁能写对表达式」，
//   在 POC 阶段引入这种自由度只会制造绕过面。
//
// 版本号变更意味着授权语义变化：已有的 Mandate 记录的 actions 是字符串 ID，
// 若某个 ID 被移除或语义改变，必须提升 policyVersion 并让旧授权重新签发。

import { authError, AUTH_ERROR } from './errors.mjs';

export const ACTION_CATALOG_VERSION = 'poc-13-action-catalog-v4';

/** 组织管理动作。 */
const ORGANIZATION_ACTIONS = Object.freeze([
  'organization.principal.register',
  'organization.committee.create',
  'organization.committee.reparent',
  'organization.committee.archive',
  'organization.membership.grant',
  'organization.membership.revoke',
  'organization.role.define',
  'organization.role.assign',
  'organization.role.revoke',
  // POC-07：组织读取动作（读取不是天然安全的）
  'organization.committee.read',
  'organization.principal.read',
  'organization.membership.read',
  'organization.role.read',
]);

/** 授权管理动作。 */
const AUTHORIZATION_ACTIONS = Object.freeze([
  'authorization.mandate.issue',
  'authorization.mandate.revoke',
  'authorization.delegation.create',
  'authorization.delegation.revoke',
  // POC-07：授权读取动作
  'authorization.mandate.read',
  'authorization.delegation.read',
]);

/**
 * 治理动作（POC-05）。
 *
 * 会议、提案、表决、决议、纪要都是组织事实，权限同样来自 Mandate，
 * 不来自职务名称（主席/秘书/委员长都不自动获得任何治理权）。
 */
const GOVERNANCE_ACTIONS = Object.freeze([
  'governance.meeting.create',
  'governance.meeting.open',
  'governance.meeting.attendance.record',
  'governance.meeting.close',
  'governance.meeting.cancel',
  'governance.meeting.read',

  'governance.proposal.submit',
  'governance.proposal.amend',
  'governance.proposal.withdraw',
  'governance.proposal.defer',
  'governance.proposal.read',

  'governance.vote.open',
  'governance.vote.cast',
  'governance.vote.close',
  'governance.vote.read',

  'governance.decision.read',

  'governance.minutes.draft',
  'governance.minutes.approve',
  'governance.minutes.read',

  // POC-13：议程与正式决议（读写分离；读动作不能执行写操作）
  'governance.agenda.create',
  'governance.agenda.edit',
  'governance.agenda.freeze',
  'governance.agenda.amend',
  'governance.resolution.issue',
  'governance.resolution.supersede',
]);

/**
 * 知识档案动作（POC-06）。
 *
 * 知识权限同样来自 Mandate，不来自职务名称或 Root 身份。
 */
const KNOWLEDGE_ACTIONS = Object.freeze([
  'knowledge.item.create',
  'knowledge.item.read',
  'knowledge.item.version.add',
  'knowledge.item.archive',
  'knowledge.item.search',
  'knowledge.reference.link',
  'knowledge.official.link',
  'knowledge.trace.read',

  // POC-10：外部知识来源（Obsidian CLI Vault）。
  // 与 knowledge.item.* 分开：item 是 Committee 自己的知识库对象，
  // source/document 是外部 Vault 中的文档，权限与数据域语义不同。
  'knowledge.source.read',
  'knowledge.document.read',
  'knowledge.document.create',
  'knowledge.document.append',
  'knowledge.change.propose',
  'knowledge.change.apply',
  'knowledge.audit.read',

  // POC-11：知识工作包（项目任务 + 上下文 + 产出 + 提案的追溯壳）
  'knowledge.work.read',
  'knowledge.work.create',
  'knowledge.work.manage',
  // POC-12：复核动作与执行动作分离——Agent 不得自行批准自己的成果
  'knowledge.work.review',
]);

/**
 * 审计读取动作（POC-06）。
 *
 * Runtime / Tool Journal 的读取不能因为「本地 UI 需要展示」就绕过授权。
 */
const AUDIT_ACTIONS = Object.freeze([
  'audit.runtime.read',
  'audit.tool-invocation.read',
]);

/**
 * Runtime 执行动作（POC-04）。
 *
 * 与 tool.* 分开：Runtime 是「执行引擎的接入边界」，工具是「副作用入口」。
 * 启动一个 Run 不等于允许它调用工具 —— 每次工具调用仍要单独过 Tool Gateway。
 */
const RUNTIME_ACTIONS = Object.freeze([
  'runtime.run.start',
  'runtime.run.read',
  'runtime.run.cancel',
  'runtime.run.resume',
  'runtime.run.inspect',
  'runtime.run.events.read',
  'runtime.run.checkpoint.content.read',
  'runtime.run.result.read',
  'runtime.run.artifact.read',
]);

/** 工具执行动作。 */
const TOOL_ACTIONS = Object.freeze([
  'tool.invoke.read',
  'tool.invoke.write',
  'tool.invoke.process',
]);

export const ALL_ACTIONS = Object.freeze([
  ...ORGANIZATION_ACTIONS,
  ...AUTHORIZATION_ACTIONS,
  ...TOOL_ACTIONS,
  ...RUNTIME_ACTIONS,
  ...GOVERNANCE_ACTIONS,
  ...KNOWLEDGE_ACTIONS,
  ...AUDIT_ACTIONS,
]);

const ACTION_SET = new Set(ALL_ACTIONS);

/**
 * 系统保护动作：即使有 Mandate 也不允许执行。
 *
 * 这是当前安全实现的最低保护集合，**不是**最终的根保留事项清单。
 * 完整的根保留事项属于用户的治理意志，本阶段不擅自定义。
 *
 * 这些动作在本阶段根本没有实现，列出来是为了：
 * 1. 明确「不存在」而不是「忘了保护」；
 * 2. 若将来实现，必须先经过用户确认并更新这里。
 */
export const SYSTEM_GUARDED_ACTIONS = Object.freeze([
  'system.root.initialize',
  'system.root.replace',
  'system.credentials.configure',
  'system.root-charter.activate',
  'system.root-charter.amend',
  'system.trust-root.change',
  'system.policy.activate',
  'system.tool-adapter.enable',
  'system.runtime.adapter.register',
  'system.runtime.adapter.enable',
  'system.runtime.adapter.disable',
  'system.runtime.adapter.replace',
  'system.runtime.policy.modify',
]);

const SYSTEM_GUARDED_SET = new Set(SYSTEM_GUARDED_ACTIONS);

export function isKnownAction(action) {
  return typeof action === 'string' && ACTION_SET.has(action);
}

export function isSystemGuardedAction(action) {
  return typeof action === 'string' && SYSTEM_GUARDED_SET.has(action);
}

/** 校验 action 是否合法，非法即抛（默认拒绝）。 */
export function assertKnownAction(action) {
  if (!isKnownAction(action)) {
    throw authError(
      AUTH_ERROR.UNKNOWN_ACTION,
      `未知 action：${String(action)}（action catalog 版本 ${ACTION_CATALOG_VERSION}）`,
      { action },
    );
  }
  return action;
}

/** 按前缀分组，便于策略层判断「这是组织动作还是工具动作」。 */
export function actionDomain(action) {
  if (typeof action !== 'string') return null;
  if (action.startsWith('organization.')) return 'organization';
  if (action.startsWith('authorization.')) return 'authorization';
  if (action.startsWith('tool.')) return 'tool';
  if (action.startsWith('runtime.')) return 'runtime';
  if (action.startsWith('governance.')) return 'governance';
  if (action.startsWith('knowledge.')) return 'knowledge';
  if (action.startsWith('audit.')) return 'audit';
  if (action.startsWith('system.')) return 'system';
  return null;
}

export const ACTION_GROUPS = Object.freeze({
  organization: ORGANIZATION_ACTIONS,
  runtime: RUNTIME_ACTIONS,
  governance: GOVERNANCE_ACTIONS,
  knowledge: KNOWLEDGE_ACTIONS,
  audit: AUDIT_ACTIONS,
  authorization: AUTHORIZATION_ACTIONS,
  tool: TOOL_ACTIONS,
  system: SYSTEM_GUARDED_ACTIONS,
});

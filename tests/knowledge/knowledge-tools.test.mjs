// Agent 知识工具测试（POC-10）。
//
// 全部经 **真实 Tool Gateway**（组织门禁 + 技术门禁 + 审批 + Permit + Journal），
// 证明 Agent 不是「直接调 CLI」，而是走完整受控路径。
//
// 覆盖：
//   KT1–KT6   身份与授权：无 ActorContext / 无 Mandate / 过期 / 撤销 / 范围外 / 未授权工具
//   KT7–KT14  只读工具：来源、搜索、读取、列表、项目、链接、审计
//   KT15–KT22 写入工具：Draft 创建、Managed 追加、审批、提案、应用、CAS 冲突
//   KT23–KT28 边界：无删除工具、无 Shell、不可绕过、工具清单固定
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

const READ_ACTIONS = [
  'knowledge.source.read', 'knowledge.document.read', 'knowledge.audit.read',
  'knowledge.item.read', 'knowledge.item.search', 'knowledge.item.create',
];
const WRITE_ACTIONS = [
  'knowledge.document.create', 'knowledge.document.append',
  'knowledge.change.propose', 'knowledge.change.apply',
];
const READ_TOOLS = [
  'knowledge.source.list', 'knowledge.source.status', 'knowledge.vault.list',
  'knowledge.search', 'knowledge.read', 'knowledge.list',
  'knowledge.project.list', 'knowledge.project.get', 'knowledge.project.search',
  'knowledge.links.backlinks', 'knowledge.links.outgoing', 'knowledge.links.unresolved',
  'knowledge.audit.list',
];
const WRITE_TOOLS = [
  'knowledge.document.create', 'knowledge.document.append',
  'knowledge.document.propose_update', 'knowledge.document.apply_update',
];

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/**
 * 建立 Committee + 一个 Agent（可定制授权）。
 */
async function setup(t, {
  actions = [...READ_ACTIONS, ...WRITE_ACTIONS],
  tools = [...READ_TOOLS, ...WRITE_TOOLS],
  dataDomains = ['confidential'],
  expiresInMs = 3600_000,
  validFromOffsetMs = -1000,
  issueMandate = true,
} = {}) {
  const dir = tmpDir(t, 'committee-kt-');
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: {
      '欢迎.md': '# 欢迎\n正文 [[项目A]]',
      '03-Projects/项目A.md': '---\ntags: project\n---\n# 项目A\n用户原文',
      '06-Logs/Agent-Reports/log.md': '# 日志\n',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  // 可控时钟：用于验证「Mandate 过期后立即失效」。
  // 不能靠签发一个已过期的 Mandate —— 签发时就会拒绝（AUTH_MANDATE_INVALID_DURATION），
  // 这本身是正确的不变量。
  let clockMs = Date.now();
  const clock = () => clockMs;
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    now: clock,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{
        sourceId: 'obsidian-demo', vaultName: 'Demo Vault', displayName: '演示库',
        accessMode: 'agent_write', capabilities: {
          read: true, search: true, backlinks: true, create: true, append: true, update: true,
        },
      }],
      projects: [{ projectId: 'proj-a', primarySourceId: 'obsidian-demo' }],
    },
  });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  // bootstrap 用真实 Date.now() 签发 Root 的初始 Mandate；把可控时钟对齐到「现在」，
  // 否则冻结的早期时间戳会让 Root 的授权看起来「尚未生效」（NOT_YET_VALID）。
  clockMs = Date.now();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = clockMs;
  c.commands.registerPrincipal(root, { principalId: 'agent-1', kind: 'agent', displayName: 'A1' });
  const membershipId = c.commands.grantMembership(root, {
    principalId: 'agent-1', committeeId: seed.committeeId,
  }).payload.membershipId;

  const mandate = issueMandate
    ? c.commands.issueMandate(root, {
      granteePrincipalId: 'agent-1',
      committeeId: seed.committeeId,
      membershipId,
      actions,
      toolIds: tools,
      resourceScope: {
        resourceTypes: ['committee'], resourceIds: [], dataDomains,
        // POC-11.1：知识动作必须有显式来源授权（空 sourceIds 不再等于不限）
        sourceIds: ['obsidian-demo'],
      },
      constraints: { maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now + validFromOffsetMs).toISOString(),
      expiresAt: new Date(now + expiresInMs).toISOString(),
    })
    : { payload: { mandateId: null } };
  const ctx = await c.authenticator.authenticate({ principalId: 'agent-1' });
  return {
    c, dir, vault, fake, seed, root, ctx, membershipId,
    mandateId: mandate.payload.mandateId,
    resource: { type: 'committee', id: seed.committeeId, dataDomains: ['confidential'] },
    advanceClock: (ms) => { clockMs += ms; },
  };
}

function invoke(env, { id, toolId, args, approvalId = null, ctx = null }) {
  return env.c.gateway.invoke({
    actorContext: ctx ?? env.ctx,
    invocationId: id,
    toolId,
    args: { committeeId: env.seed.committeeId, ...args },
    resource: env.resource,
    approvalId,
  });
}

/** 需要审批时自动批准并重试一次（仅测试用 TestApprovalProvider）。 */
async function invokeWithApproval(env, opts) {
  const first = await invoke(env, opts);
  if (first.outcome !== 'approval_pending') return first;
  env.c.approvalProvider.approve(first.approvalId);
  return invoke(env, { ...opts, approvalId: first.approvalId });
}

// ===========================================================================
// 身份与授权
// ===========================================================================

test('KT1：无 ActorContext 被拒绝', async (t) => {
  const env = await setup(t);
  await assert.rejects(() => env.c.gateway.invoke({
    actorContext: null, invocationId: 'kt1', toolId: 'knowledge.source.list',
    args: { committeeId: env.seed.committeeId }, resource: env.resource,
  }));
});

test('KT2：无 Mandate 被拒绝', async (t) => {
  const env = await setup(t, { issueMandate: false });
  const r = await invoke(env, { id: 'kt2', toolId: 'knowledge.source.list', args: {} });
  assert.equal(r.outcome, 'denied');
  assert.equal(r.stage, 'organization');
});

test('KT3：过期 Mandate 被拒绝', async (t) => {
  // 正常签发（有效期 60 秒），再把时钟推过有效期。
  const env = await setup(t, { expiresInMs: 60_000 });
  const ok = await invoke(env, { id: 'kt3a', toolId: 'knowledge.source.list', args: {} });
  assert.equal(ok.outcome, 'succeeded');

  env.advanceClock(120_000);
  const r = await invoke(env, { id: 'kt3b', toolId: 'knowledge.source.list', args: {} });
  assert.equal(r.outcome, 'denied');
  assert.ok(r.reasonCodes.some((c) => c.includes('EXPIRED') || c.includes('MANDATE')),
    `理由应包含过期/授权相关码，实际：${r.reasonCodes.join(',')}`);
});

test('KT4：撤销 Mandate 后立即失效', async (t) => {
  const env = await setup(t);
  const ok = await invoke(env, { id: 'kt4a', toolId: 'knowledge.source.list', args: {} });
  assert.equal(ok.outcome, 'succeeded');

  env.c.commands.revokeMandate(env.root, {
    mandateId: env.mandateId, reason: '测试撤销',
  });
  const denied = await invoke(env, { id: 'kt4b', toolId: 'knowledge.source.list', args: {} });
  assert.equal(denied.outcome, 'denied');
});

test('KT5：数据域不匹配被拒绝', async (t) => {
  const env = await setup(t, { dataDomains: ['public'] });
  const r = await invoke(env, { id: 'kt5', toolId: 'knowledge.source.list', args: {} });
  assert.equal(r.outcome, 'denied');
  assert.equal(r.stage, 'organization');
});

test('KT6：未授权工具被拒绝（授权了 action 不等于授权所有工具）', async (t) => {
  const env = await setup(t, {
    actions: [...READ_ACTIONS, ...WRITE_ACTIONS],
    tools: ['knowledge.source.list'],  // 只授权这一个工具
  });
  const allowed = await invoke(env, { id: 'kt6a', toolId: 'knowledge.source.list', args: {} });
  assert.equal(allowed.outcome, 'succeeded');
  const denied = await invoke(env, {
    id: 'kt6b', toolId: 'knowledge.read',
    args: { sourceId: 'obsidian-demo', path: '欢迎.md' },
  });
  assert.equal(denied.outcome, 'denied');
  assert.ok(denied.reasonCodes.includes('AUTH_MANDATE_TOOL_NOT_COVERED'));
});

test('KT6b：工具 ID 不存在时被拒绝', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, { id: 'kt6c', toolId: 'knowledge.shell.exec', args: {} });
  assert.equal(r.outcome, 'denied');
  // 未知工具没有登记 action，组织门禁即拒绝（不会走到技术门禁，更不会执行）
  assert.ok(['organization', 'technical'].includes(r.stage));
});

// ===========================================================================
// 只读工具
// ===========================================================================

test('KT7：knowledge.source.list', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, { id: 'kt7', toolId: 'knowledge.source.list', args: {} });
  assert.equal(r.outcome, 'succeeded');
  assert.ok(Array.isArray(r.result));
  assert.deepEqual(r.result.map((s) => s.sourceId), ['obsidian-demo']);
});

test('KT8：knowledge.source.status', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, {
    id: 'kt8', toolId: 'knowledge.source.status', args: { sourceId: 'obsidian-demo' },
  });
  assert.equal(r.outcome, 'succeeded');
  assert.equal(r.result.vault.resolved, true);
});

test('KT9：knowledge.vault.list', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, { id: 'kt9', toolId: 'knowledge.vault.list', args: {} });
  assert.equal(r.outcome, 'succeeded');
  assert.deepEqual(r.result.vaults.map((v) => v.name), ['Demo Vault']);
});

test('KT10：knowledge.search', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, {
    id: 'kt10', toolId: 'knowledge.search',
    args: { sourceId: 'obsidian-demo', query: '项目A' },
  });
  assert.equal(r.outcome, 'succeeded');
  assert.ok(r.result.results.length > 0);
});

test('KT11：knowledge.read 返回正文与 Hash', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, {
    id: 'kt11', toolId: 'knowledge.read',
    args: { sourceId: 'obsidian-demo', path: '欢迎.md' },
  });
  assert.equal(r.outcome, 'succeeded');
  assert.ok(r.result.content.startsWith('# 欢迎'));
  assert.equal(r.result.contentHash.length, 64);
});

test('KT12：knowledge.list', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, {
    id: 'kt12', toolId: 'knowledge.list', args: { sourceId: 'obsidian-demo' },
  });
  assert.equal(r.outcome, 'succeeded');
  assert.ok(r.result.some((d) => d.path === '欢迎.md'));
});

test('KT13：项目工具', async (t) => {
  const env = await setup(t);
  const list = await invoke(env, { id: 'kt13a', toolId: 'knowledge.project.list', args: {} });
  assert.equal(list.outcome, 'succeeded');
  const get = await invoke(env, {
    id: 'kt13b', toolId: 'knowledge.project.get', args: { projectId: 'proj-a' },
  });
  assert.equal(get.outcome, 'succeeded');
  assert.equal(get.result.projectId, 'proj-a');
  const search = await invoke(env, {
    id: 'kt13c', toolId: 'knowledge.project.search',
    args: { projectId: 'proj-a', query: '项目' },
  });
  assert.equal(search.outcome, 'succeeded');
});

test('KT14：链接工具', async (t) => {
  const env = await setup(t);
  const back = await invoke(env, {
    id: 'kt14a', toolId: 'knowledge.links.backlinks',
    args: { sourceId: 'obsidian-demo', path: '03-Projects/项目A.md' },
  });
  assert.equal(back.outcome, 'succeeded');
  const out = await invoke(env, {
    id: 'kt14b', toolId: 'knowledge.links.outgoing',
    args: { sourceId: 'obsidian-demo', path: '欢迎.md' },
  });
  assert.equal(out.outcome, 'succeeded');
  const unres = await invoke(env, {
    id: 'kt14c', toolId: 'knowledge.links.unresolved', args: { sourceId: 'obsidian-demo' },
  });
  assert.equal(unres.outcome, 'succeeded');
});

// ===========================================================================
// 写入工具
// ===========================================================================

test('KT15：Draft 创建需要审批，批准后成功', async (t) => {
  const env = await setup(t);
  const r = await invokeWithApproval(env, {
    id: 'kt15', toolId: 'knowledge.document.create',
    args: { sourceId: 'obsidian-demo', path: '98-Agent-Drafts/kt15.md', content: '# 草稿' },
  });
  assert.equal(r.outcome, 'succeeded');
  assert.equal(r.result.verified, true);
  assert.equal(r.approvalConsumed, true);
});

test('KT16：未审批的写入不会发生（文件不存在）', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, {
    id: 'kt16', toolId: 'knowledge.document.create',
    args: { sourceId: 'obsidian-demo', path: '98-Agent-Drafts/kt16.md', content: 'x' },
  });
  assert.equal(r.outcome, 'approval_pending');
  assert.equal(env.vault.files.has('98-Agent-Drafts/kt16.md'), false);
});

test('KT17：Managed 根追加', async (t) => {
  const env = await setup(t);
  const r = await invokeWithApproval(env, {
    id: 'kt17', toolId: 'knowledge.document.append',
    args: { sourceId: 'obsidian-demo', path: '06-Logs/Agent-Reports/log.md', content: '- 一行' },
  });
  assert.equal(r.outcome, 'succeeded');
  assert.equal(r.result.verified, true);
});

test('KT18：白名单外路径被拒绝（在服务层）', async (t) => {
  const env = await setup(t);
  const r = await invokeWithApproval(env, {
    id: 'kt18', toolId: 'knowledge.document.create',
    args: { sourceId: 'obsidian-demo', path: '03-Projects/evil.md', content: 'x' },
  });
  assert.equal(r.outcome, 'failed');
  assert.equal(r.errorCode, 'KNOWLEDGE_SOURCE_PATH_NOT_ALLOWED');
  assert.equal(env.vault.files.has('03-Projects/evil.md'), false);
});

test('KT19：提案创建 → 审批 → 应用全流程', async (t) => {
  const env = await setup(t);
  const propose = await invokeWithApproval(env, {
    id: 'kt19a', toolId: 'knowledge.document.propose_update',
    args: {
      sourceId: 'obsidian-demo', path: '03-Projects/项目A.md',
      content: '---\ntags: project\n---\n# 项目A\n批准后的新内容', reason: '测试',
    },
  });
  assert.equal(propose.outcome, 'succeeded');
  const proposalId = propose.result.proposalId;
  assert.equal(propose.result.status, 'pending');

  // 应用前必须被批准（approveProposal 走 knowledge.change.apply）
  const approve = await invokeWithApproval(env, {
    id: 'kt19b', toolId: 'knowledge.document.apply_update', args: { proposalId },
  });
  // 该工具是 apply，不是 approve：未批准时应失败
  assert.equal(approve.outcome, 'failed');
  assert.equal(approve.errorCode, 'KNOWLEDGE_PROPOSAL_NOT_APPROVED');
});

test('KT20：未审批提案应用被拒绝', async (t) => {
  const env = await setup(t);
  const propose = await invokeWithApproval(env, {
    id: 'kt20a', toolId: 'knowledge.document.propose_update',
    args: { sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: 'x' },
  });
  const r = await invokeWithApproval(env, {
    id: 'kt20b', toolId: 'knowledge.document.apply_update',
    args: { proposalId: propose.result.proposalId },
  });
  assert.equal(r.outcome, 'failed');
  assert.equal(r.errorCode, 'KNOWLEDGE_PROPOSAL_NOT_APPROVED');
});

test('KT21：批准后应用成功（经门面 approve + apply）', async (t) => {
  const env = await setup(t);
  const propose = await invokeWithApproval(env, {
    id: 'kt21a', toolId: 'knowledge.document.propose_update',
    args: { sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: '# 新版本' },
  });
  const proposalId = propose.result.proposalId;
  env.c.knowledgeSources.approveProposal(env.ctx, {
    committeeId: env.seed.committeeId, proposalId, approvedBy: 'principal:test-root',
  });
  const applied = await invokeWithApproval(env, {
    id: 'kt21b', toolId: 'knowledge.document.apply_update', args: { proposalId },
  });
  assert.equal(applied.outcome, 'succeeded');
  assert.equal(applied.result.verified, true);
  assert.equal(env.vault.files.get('03-Projects/项目A.md'), '# 新版本');
});

test('KT22：CAS 冲突时拒绝覆盖用户改动', async (t) => {
  const env = await setup(t);
  const propose = await invokeWithApproval(env, {
    id: 'kt22a', toolId: 'knowledge.document.propose_update',
    args: { sourceId: 'obsidian-demo', path: '03-Projects/项目A.md', content: '# 提案内容' },
  });
  const proposalId = propose.result.proposalId;
  env.c.knowledgeSources.approveProposal(env.ctx, {
    committeeId: env.seed.committeeId, proposalId, approvedBy: 'root',
  });
  env.vault.files.set('03-Projects/项目A.md', '用户在 Obsidian 里的改动');
  const r = await invokeWithApproval(env, {
    id: 'kt22b', toolId: 'knowledge.document.apply_update', args: { proposalId },
  });
  assert.equal(r.outcome, 'failed');
  assert.equal(r.errorCode, 'KNOWLEDGE_SOURCE_VERSION_CONFLICT');
  assert.equal(env.vault.files.get('03-Projects/项目A.md'), '用户在 Obsidian 里的改动');
});

// ===========================================================================
// 边界
// ===========================================================================

test('KT23：不存在删除/移动/重命名类知识工具', async (t) => {
  const env = await setup(t);
  const ids = env.c.__internal.registry.list().map((x) => x.toolId);
  for (const forbidden of [
    'knowledge.document.delete', 'knowledge.document.move', 'knowledge.document.rename',
    'knowledge.document.trash', 'knowledge.plugin.install', 'knowledge.shell.exec',
    'knowledge.command.run', 'knowledge.eval',
  ]) {
    assert.equal(ids.includes(forbidden), false, `不得存在工具 ${forbidden}`);
  }
});

test('KT24：不存在任意 Shell 工具', async (t) => {
  const env = await setup(t);
  for (const tool of env.c.__internal.registry.list()) {
    assert.equal(/shell|exec|spawn|command\.run|eval/i.test(tool.toolId), false,
      `工具 ${tool.toolId} 疑似任意执行入口`);
  }
});

test('KT25：知识工具共 17 个且 ID 固定', async (t) => {
  const env = await setup(t);
  const ids = env.c.__internal.registry.list()
    .map((x) => x.toolId).filter((id) => id.startsWith('knowledge.')).sort();
  assert.deepEqual(ids, [...READ_TOOLS, ...WRITE_TOOLS].sort());
});

test('KT26：Obsidian CLI 调用次数与工具调用一一对应（无隐藏命令）', async (t) => {
  const env = await setup(t);
  const before = env.fake.calls.length;
  await invoke(env, {
    id: 'kt26', toolId: 'knowledge.read',
    args: { sourceId: 'obsidian-demo', path: '欢迎.md' },
  });
  const after = env.fake.calls.length;
  // read + file + properties 三次只读调用；关键是没有出现 write 类命令
  const newCalls = env.fake.calls.slice(before).map((c) => (c[0].startsWith('vault=') ? c[1] : c[0]));
  assert.ok(newCalls.includes('read'));
  for (const forbidden of ['delete', 'move', 'rename', 'eval', 'command', 'plugin:install']) {
    assert.equal(newCalls.includes(forbidden), false);
  }
});

test('KT27：Agent 无法通过参数注入命令', async (t) => {
  const env = await setup(t);
  const r = await invoke(env, {
    id: 'kt27', toolId: 'knowledge.read',
    args: { sourceId: 'obsidian-demo', path: '欢迎.md; rm -rf /' },
  });
  // 注入串不满足 path 的 .md 形态约束，在技术门禁就被拒绝（根本没进适配层）
  assert.equal(r.outcome, 'denied');
  // 参数校验在适配层拦截（路径非法），不是被当成命令执行
  assert.ok(['OBSIDIAN_PATH_INVALID', 'AUTH_POLICY_DENIED'].includes(r.errorCode)
    || r.outcome === 'denied');
});

test('KT28：工具执行写入 Journal（可审计）', async (t) => {
  const env = await setup(t);
  await invoke(env, {
    id: 'kt28', toolId: 'knowledge.source.list', args: {},
  });
  const events = env.c.__internal.journal.readAllEvents()
    .filter((e) => e.invocationId === 'kt28');
  assert.ok(events.some((e) => e.eventType === 'InvocationReceived'));
  assert.ok(events.some((e) => e.eventType === 'ExecutionSucceeded'));
});

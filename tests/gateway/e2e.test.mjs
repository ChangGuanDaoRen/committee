// 端到端测试（POC-03）：完整走一遍「合成组织 → 授权 → 委派 → 双门禁 → 审批 → 执行 → 撤销 → 重建」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { makeTempDirFor } from '../authorization/helpers.mjs';

test('E2E：完整授权与执行流程', async (t) => {
  const dir = makeTempDirFor(t, 'committee-e2e-');
  const file = path.join(dir, 'org.db');
  const journalFile = path.join(dir, 'tool-journal.db');

  // 1) 创建临时 Org Store 与 Tool Execution Journal
  const c = openCommittee({ file, journalFile, mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  assert.equal(c.mode, MODES.TEST_ONLY);
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(journalFile));
  assert.notEqual(file, journalFile, '组织事实与执行事实必须分开存储');

  // 2) 用 TestAuthenticator 创建合成 Root、委员与 Agent
  const seed = c.bootstrap.seedSyntheticOrganization({ rootPrincipalId: 'e2e-root' });
  const rootCtx = await c.authenticator.authenticate({ principalId: 'e2e-root' });
  c.commands.registerPrincipal(rootCtx, { principalId: 'e2e-agent', kind: 'agent', displayName: '合成 Agent' });
  c.commands.registerPrincipal(rootCtx, { principalId: 'e2e-peer', kind: 'agent', displayName: '合成同事' });

  // 3) 创建委员会与成员关系
  const sub = c.commands.createCommittee(rootCtx, {
    name: '执行委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;
  const agentMembership = c.commands.grantMembership(rootCtx, {
    principalId: 'e2e-agent', committeeId: sub,
  }).payload.membershipId;
  const peerMembership = c.commands.grantMembership(rootCtx, {
    principalId: 'e2e-peer', committeeId: sub,
  }).payload.membershipId;

  // 4) 测试 Root 签发有限 Mandate（含委派权）
  const nowMs = Date.now();
  const mandate = c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'e2e-agent',
    committeeId: sub,
    membershipId: agentMembership,
    actions: ['tool.invoke.read', 'tool.invoke.write', 'authorization.delegation.create'],
    toolIds: ['demo.read', 'demo.write'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 2 * 3600 * 1000).toISOString(),
    delegable: true,
    maxDelegationDepth: 2,
  });
  const mandateId = mandate.payload.mandateId;
  const agentCtx = await c.authenticator.authenticate({ principalId: 'e2e-agent' });

  // 5) 通过有效委派产生子 Mandate
  const delegation = c.commands.createDelegation(agentCtx, {
    sourceMandateId: mandateId,
    delegateePrincipalId: 'e2e-peer',
    child: {
      membershipId: peerMembership,
      actions: ['tool.invoke.read'],
      toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
      constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600 * 1000).toISOString(),
      delegable: false,
      maxDelegationDepth: 0,
    },
  });
  const childMandateId = delegation.childMandate.payload.mandateId;
  assert.ok(childMandateId);
  const peerCtx = await c.authenticator.authenticate({ principalId: 'e2e-peer' });

  // 6) Agent 请求 demo.read，双门禁通过后模拟执行
  const readResult = await c.gateway.invoke({
    actorContext: agentCtx,
    invocationId: 'e2e-read-1',
    toolId: 'demo.read',
    args: { resourceId: 'doc-1' },
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(readResult.outcome, 'succeeded');
  assert.equal(readResult.executed, true);

  // 6b) 被委派者也能读（走子 Mandate）
  const peerRead = await c.gateway.invoke({
    actorContext: peerCtx,
    invocationId: 'e2e-read-peer',
    toolId: 'demo.read',
    args: { resourceId: 'doc-1' },
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(peerRead.outcome, 'succeeded');

  // 7) Agent 请求 demo.write，进入 approval_pending
  const pending = await c.gateway.invoke({
    actorContext: agentCtx,
    invocationId: 'e2e-write-1',
    toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' },
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(pending.outcome, 'approval_pending');
  assert.ok(pending.approvalId);

  // 8) 使用 TestApprovalProvider 审批精确指纹
  const approved = c.approvalProvider.approve(pending.approvalId);
  assert.equal(approved.status, 'approved');

  // 9) 审批成功后执行一次模拟写入
  const writeResult = await c.gateway.invoke({
    actorContext: agentCtx,
    invocationId: 'e2e-write-1',
    toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' },
    resource: { type: 'demo', id: 'doc-1' },
    approvalId: pending.approvalId,
  });
  assert.equal(writeResult.outcome, 'succeeded');
  assert.equal(writeResult.executed, true);

  // 10) 重复请求相同 invocationId，返回既有结果，不重复执行
  const replay = await c.gateway.invoke({
    actorContext: agentCtx,
    invocationId: 'e2e-write-1',
    toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' },
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(replay.outcome, 'succeeded');
  assert.equal(replay.replay, true);
  assert.equal(replay.executed, false);

  // 11) 修改参数后重用旧审批，必须拒绝
  const tampered = await c.gateway.invoke({
    actorContext: agentCtx,
    invocationId: 'e2e-write-2',
    toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'CHANGED' },
    resource: { type: 'demo', id: 'doc-1' },
    approvalId: pending.approvalId,
  });
  assert.notEqual(tampered.outcome, 'succeeded');

  // 12) 撤销父 Mandate，所有子授权失效
  c.commands.revokeMandate(rootCtx, { mandateId });
  assert.equal(c.queries.getMandate(mandateId).status, 'revoked');
  assert.equal(c.queries.getMandate(childMandateId).status, 'revoked', '子授权必须一并失效');

  // 13) 再次调用工具，必须拒绝
  const afterRevoke = await c.gateway.invoke({
    actorContext: agentCtx,
    invocationId: 'e2e-read-2',
    toolId: 'demo.read',
    args: { resourceId: 'doc-1' },
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(afterRevoke.outcome, 'denied');
  assert.equal(afterRevoke.executed, false);

  const peerAfterRevoke = await c.gateway.invoke({
    actorContext: peerCtx,
    invocationId: 'e2e-read-peer-2',
    toolId: 'demo.read',
    args: { resourceId: 'doc-1' },
    resource: { type: 'demo', id: 'doc-1' },
  });
  assert.equal(peerAfterRevoke.outcome, 'denied', '被委派者在父授权撤销后也必须失效');

  // 14) 重建 Org Projection 和 Journal Projection
  const orgBefore = {
    mandates: c.queries.listMandates(),
    delegations: c.queries.listDelegations(),
    overview: c.queries.getOrganizationOverview(),
  };
  const invBefore = c.queries.getInvocation('e2e-write-1');

  c.__internal.rebuildOrgProjection();
  c.__internal.rebuildJournalProjection();

  // 15) 验证所有状态、事件数量、指纹、授权链和不变量一致
  assert.deepEqual(c.queries.listMandates(), orgBefore.mandates, '重建后 Mandate 一致');
  assert.deepEqual(c.queries.listDelegations(), orgBefore.delegations, '重建后 Delegation 一致');
  assert.deepEqual(c.queries.getOrganizationOverview(), orgBefore.overview, '重建后概览一致');

  const invAfter = c.queries.getInvocation('e2e-write-1');
  assert.deepEqual(invAfter, invBefore, '重建后执行记录一致');
  assert.ok(invAfter.requestFingerprint, '指纹必须保留');

  const integrity = c.queries.checkOrganizationIntegrity();
  assert.equal(integrity.integrity.ok, true, '组织库完整性');
  assert.equal(integrity.invariants.ok, true, '组织不变量');
  assert.equal(integrity.projection.ok, true, '投影与事件一致');

  const journalIntegrity = c.queries.checkJournalIntegrity();
  assert.equal(journalIntegrity.integrity.ok, true, '执行日志完整性');
  assert.ok(journalIntegrity.projection.eventCount > 0);

  // 组织事件流不得包含工具执行记录
  const orgEventTypes = new Set(c.__internal.store.readAllEvents().map((e) => e.eventType));
  for (const forbidden of ['ExecutionStarted', 'ExecutionSucceeded', 'InvocationReceived']) {
    assert.equal(orgEventTypes.has(forbidden), false, `组织事件流不应包含 ${forbidden}`);
  }

  // 16) 关闭并清理临时目录（由 makeTempDirFor 的 t.after 完成）
  c.close();
  assert.ok(fs.existsSync(file), '关闭后文件仍在（清理由测试框架负责）');
});

test('E2E2：生产模式全链路 fail-closed', async (t) => {
  const dir = makeTempDirFor(t, 'committee-e2e2-');
  const c = openCommittee({ file: path.join(dir, 'org.db') }); // 默认 production_locked
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  assert.equal(c.mode, MODES.PRODUCTION_LOCKED);

  // 不能认证
  await assert.rejects(() => c.authenticator.authenticate({ principalId: 'anyone' }),
    (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');

  // bootstrap 不可用
  assert.throws(() => c.bootstrap.seedSyntheticOrganization(),
    (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');

  // 审批提供方不可用（不会自动批准）
  assert.throws(() => c.approvalProvider.approve('any'),
    (e) => e.code === 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED');

  // 工具调用因无身份而拒绝。
  // 生产模式下认证器本身已锁定，所以拒绝可能来自「缺上下文」或「认证器锁定」，
  // 两者都表示 fail-closed，核心是必须拒绝。
  await assert.rejects(() => c.gateway.invoke({
    actorContext: null, invocationId: 'x', toolId: 'demo.read', args: { resourceId: 'doc-1' },
  }), (e) => ['AUTH_ACTOR_CONTEXT_REQUIRED', 'AUTH_AUTHENTICATOR_PRODUCTION_LOCKED'].includes(e.code));
});

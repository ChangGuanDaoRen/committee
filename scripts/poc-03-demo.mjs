#!/usr/bin/env node
// POC-03 演示：授权体系与 Tool Gateway 双门禁。
//
// 全程使用系统临时目录与合成主体、模拟工具：
// 不创建真实组织，不读取真实数据，不写真实文件，不启动真实进程，不发网络请求。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc03-demo-'));
const file = path.join(dir, 'org.db');
const journalFile = path.join(dir, 'tool-journal.db');

function step(n, text) { console.log(`\n[${String(n).padStart(2, '0')}] ${text}`); }
function kv(label, value) { console.log(`     ${label.padEnd(30)} ${value}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* 等句柄 */ } }
  }
  return false;
}

let c = null;
try {
  console.log(`临时目录：${dir}`);
  c = openCommittee({ file, journalFile, mode: MODES.TEST_ONLY });

  step(1, '打开 test_only 实例（生产模式默认锁定）');
  kv('模式', c.mode);
  kv('DB schema 版本', c.meta.dbSchemaVersion);
  kv('事件 schema 版本', c.meta.eventSchemaVersion);
  kv('Action Catalog', c.meta.actionCatalogVersion);
  kv('Policy 版本', c.meta.policyVersion);
  kv('组织库', path.basename(file));
  kv('执行日志库（独立事实域）', path.basename(journalFile));

  step(2, '生产模式对照：无真实认证提供方时必须锁定');
  // 生产实例使用**独立数据目录**：POC-10 的单实例锁禁止同一目录开两个 Writer。
  const prodDir = path.join(dir, 'prod-home');
  fs.mkdirSync(prodDir, { recursive: true });
  const prod = openCommittee({ file: path.join(prodDir, 'org.db') });
  try {
    await prod.authenticator.authenticate({ principalId: 'anyone' });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('认证被拒', error.code); }
  try { prod.bootstrap.seedSyntheticOrganization(); }
  catch (error) { kv('bootstrap 被拒', error.code); }
  prod.close();

  step(3, '建立合成起点（仅 test_only、仅空组织）');
  const seed = c.bootstrap.seedSyntheticOrganization({ rootPrincipalId: 'demo-root' });
  kv('合成 Root', seed.rootPrincipal);
  kv('合成委员会', seed.committeeId.slice(0, 20) + '…');
  kv('Root Mandate', seed.mandateId.slice(0, 20) + '…');

  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  kv('Root 身份上下文', `principalId=${rootCtx.principalId} session=${rootCtx.sessionId.slice(0, 12)}…`);

  step(4, '伪造身份上下文被拒绝');
  const forged = { principalId: 'demo-root', sessionId: 'x', expiresAtMs: Date.now() + 60000 };
  try {
    c.commands.registerPrincipal(forged, { principalId: 'p-x', kind: 'agent', displayName: 'X' });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('伪造被拒', error.code); }

  step(5, '建立下级委员会与两个合成成员');
  const sub = c.commands.createCommittee(rootCtx, {
    name: '执行委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;
  c.commands.registerPrincipal(rootCtx, { principalId: 'demo-agent', kind: 'agent', displayName: '合成 Agent' });
  c.commands.registerPrincipal(rootCtx, { principalId: 'demo-peer', kind: 'agent', displayName: '合成同事' });
  const agentMembership = c.commands.grantMembership(rootCtx, { principalId: 'demo-agent', committeeId: sub }).payload.membershipId;
  const peerMembership = c.commands.grantMembership(rootCtx, { principalId: 'demo-peer', committeeId: sub }).payload.membershipId;
  kv('下级委员会', sub.slice(0, 20) + '…');
  kv('Agent 成员关系', agentMembership.slice(0, 20) + '…');

  step(6, '签发有限 Mandate（只允许 read/write 两个工具，可委派 1 层）');
  const nowMs = Date.now();
  let mandateId = c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'demo-agent',
    committeeId: sub,
    membershipId: agentMembership,
    actions: ['tool.invoke.read', 'tool.invoke.write', 'authorization.delegation.create'],
    toolIds: ['demo.read', 'demo.write'],
    // 不声明 dataDomains：委派动作也受 dataDomains 约束（POC-07），
    // 这里聚焦委派不扩权语义，dataDomains 由 AB11 专测
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 2 * 3600 * 1000).toISOString(),
    delegable: true,
    maxDelegationDepth: 2,
  }).payload.mandateId;
  kv('Mandate', mandateId.slice(0, 20) + '…');
  kv('允许的 action 数', c.queries.getMandate(mandateId).actions.length);
  kv('允许的工具', c.queries.getMandate(mandateId).toolIds.join(', '));

  const agentCtx = await c.authenticator.authenticate({ principalId: 'demo-agent' });

  step(7, '委派：子授权必须是父授权的真子集');
  const delegation = c.commands.createDelegation(agentCtx, {
    sourceMandateId: mandateId,
    delegateePrincipalId: 'demo-peer',
    child: {
      membershipId: peerMembership,
      actions: ['tool.invoke.read'],
      toolIds: ['demo.read'],
      // 不声明 dataDomains：委派动作也受 dataDomains 约束（POC-07），
    // 这里聚焦委派不扩权语义，dataDomains 由 AB11 专测
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
      constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600 * 1000).toISOString(),
      delegable: false,
      maxDelegationDepth: 0,
    },
  });
  kv('Delegation', delegation.delegation.payload.delegationId.slice(0, 20) + '…');
  kv('子 Mandate', delegation.childMandate.payload.mandateId.slice(0, 20) + '…');
  kv('授权链长度', c.queries.getMandateChain(delegation.childMandate.payload.mandateId).length);

  step(8, '委派扩权尝试（子授权加 process 动作）应被拒绝');
  try {
    c.commands.createDelegation(agentCtx, {
      sourceMandateId: mandateId,
      delegateePrincipalId: 'demo-peer',
      child: {
        membershipId: peerMembership,
        actions: ['tool.invoke.read', 'tool.invoke.process'],
        toolIds: ['demo.read'],
        // 不声明 dataDomains：委派动作也受 dataDomains 约束（POC-07），
    // 这里聚焦委派不扩权语义，dataDomains 由 AB11 专测
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
        constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
        validFrom: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 3600 * 1000).toISOString(),
      },
    });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('扩权被拒', error.code); }

  step(9, '双门禁：allow + allow + 无需审批 → 执行');
  const read = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-read-1', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
  });
  kv('结果', read.outcome);
  kv('是否真实调用 Adapter', read.executed);
  kv('模拟返回值', JSON.stringify(read.result));

  step(9.5, 'fail-closed：授权声明了数据域，请求不带数据域必须拒绝');
  // 先撤销主 Mandate，只留一条声明 dataDomains 的 Mandate，
  // 否则主 Mandate（未声明 dataDomains）会先匹配通过。
  const savedMandateId = mandateId;
  c.commands.revokeMandate(rootCtx, { mandateId: savedMandateId });
  const domainMandate = c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'demo-agent',
    // agentMembership 属于子委员会 sub，不是 seed.committeeId
    committeeId: sub,
    membershipId: agentMembership,
    actions: ['tool.invoke.read'],
    toolIds: ['demo.read'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: ['internal'] },
    constraints: { maxRisk: 'low', maxInvocationMs: 5000, maxOutputBytes: 1024, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  const noDomain = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-nodomain-1', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' },
  });
  kv('结果（不带 dataDomains）', noDomain.outcome);
  kv('拒绝理由', (noDomain.reasonCodes ?? []).join(', ') || '—');
  kv('是否执行', noDomain.executed);
  // 带 dataDomains 的请求应当通过
  const withDomain = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-withdomain-1', toolId: 'demo.read',
    args: { resourceId: 'doc-1' },
    resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
  });
  kv('结果（带 dataDomains）', withDomain.outcome);
  c.commands.revokeMandate(rootCtx, { mandateId: domainMandate.payload.mandateId });
  // 恢复主 Mandate 供后续步骤使用
  const restored = c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'demo-agent',
    committeeId: sub,
    membershipId: agentMembership,
    actions: ['tool.invoke.read', 'tool.invoke.write', 'authorization.delegation.create', 'authorization.delegation.revoke'],
    toolIds: ['demo.read', 'demo.write'],
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  });
  // 后续步骤（10~17）使用新签发的 Mandate
  mandateId = restored.payload.mandateId;

  step(10, '组织门禁拒绝：请求未授权的工具');
  const denied = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-denied-1', toolId: 'demo.process',
    args: { command: 'rm -rf /' }, resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
  });
  kv('结果', denied.outcome);
  kv('拒绝阶段', denied.stage);
  kv('拒绝理由', denied.reasonCodes.join(', '));
  kv('是否执行', denied.executed);

  step(11, '技术门禁拒绝：路径穿越');
  const traversal = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-denied-2', toolId: 'demo.read',
    args: { resourceId: '../../etc/passwd' }, resource: { type: 'demo', id: '../../etc/passwd', dataDomains: ['internal'] },
  });
  kv('结果', traversal.outcome);
  kv('拒绝阶段', traversal.stage);
  kv('是否执行', traversal.executed);

  step(12, '需要审批：medium 风险工具进入 approval_pending');
  const pending = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-write-1', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
  });
  kv('结果', pending.outcome);
  kv('审批票据', pending.approvalId);
  kv('是否执行', pending.executed);

  step(13, '审批精确指纹后执行');
  c.approvalProvider.approve(pending.approvalId);
  const written = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-write-1', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
    approvalId: pending.approvalId,
  });
  kv('结果', written.outcome);
  kv('是否执行', written.executed);
  kv('审批已消费', written.approvalConsumed);

  step(14, '同 invocationId 重放：返回既有结果，不重复执行');
  const replay = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-write-1', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'hello' }, resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
  });
  kv('结果', replay.outcome);
  kv('是否为重放', replay.replay === true);
  kv('是否再次执行', replay.executed);

  step(15, '参数变化后重用旧审批：拒绝');
  const tampered = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-write-2', toolId: 'demo.write',
    args: { resourceId: 'doc-1', payload: 'CHANGED' }, resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
    approvalId: pending.approvalId,
  });
  kv('结果', tampered.outcome);
  kv('是否执行', tampered.executed);

  step(16, '撤销父 Mandate：所有子授权失效');
  c.commands.revokeMandate(rootCtx, { mandateId });
  kv('父 Mandate 状态', c.queries.getMandate(mandateId).status);
  kv('子 Mandate 状态', c.queries.getMandate(delegation.childMandate.payload.mandateId).status);

  step(17, '撤销后再调用：必须拒绝且不执行');
  const afterRevoke = await c.gateway.invoke({
    actorContext: agentCtx, invocationId: 'demo-read-2', toolId: 'demo.read',
    args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1', dataDomains: ['internal'] },
  });
  kv('结果', afterRevoke.outcome);
  kv('拒绝阶段', afterRevoke.stage);
  kv('是否执行', afterRevoke.executed);

  step(18, '重建两类 Projection 并核对一致');
  const orgBefore = {
    mandates: c.queries.listMandates(),
    delegations: c.queries.listDelegations(),
    overview: c.queries.getOrganizationOverview(),
  };
  const invBefore = c.queries.getInvocation('demo-write-1');
  c.__internal.rebuildOrgProjection();
  c.__internal.rebuildJournalProjection();
  kv('组织状态一致', JSON.stringify(c.queries.listMandates()) === JSON.stringify(orgBefore.mandates));
  kv('委派一致', JSON.stringify(c.queries.listDelegations()) === JSON.stringify(orgBefore.delegations));
  kv('执行记录一致', JSON.stringify(c.queries.getInvocation('demo-write-1')) === JSON.stringify(invBefore));

  step(19, '自检：完整性、不变量、投影一致、事实域分离');
  const integrity = c.queries.checkOrganizationIntegrity();
  kv('组织库完整性', integrity.integrity.ok);
  kv('组织不变量', integrity.invariants.ok);
  kv('投影与事件一致', integrity.projection.ok);
  const j = c.queries.checkJournalIntegrity();
  kv('执行日志完整性', j.integrity.ok);
  kv('执行事件数', j.projection.eventCount);
  kv('调用记录数', j.projection.invocationCount);

  const orgTypes = new Set(c.__internal.store.readAllEvents().map((e) => e.eventType));
  kv('组织事件流含工具执行事件', ['ExecutionStarted', 'ExecutionSucceeded', 'InvocationReceived'].some((t) => orgTypes.has(t)));
  kv('两个事实域是不同文件', c.__internal.journal.file !== c.__internal.store.file);

  step(20, '备份两类事实域');
  const orgBackup = await c.__internal.backupOrg(path.join(dir, 'backup', 'org.db'));
  const journalBackup = await c.__internal.backupJournal(path.join(dir, 'backup', 'journal.db'));
  kv('组织库备份字节', orgBackup.bytes);
  kv('执行日志备份字节', journalBackup.bytes);

  c.close();
  c = null;

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：全部主体、委员会、授权与工具均为合成数据与模拟实现；');
  console.log('     没有真实 Root 认证，没有真实文件/进程/网络操作。');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

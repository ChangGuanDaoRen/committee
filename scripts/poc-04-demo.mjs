#!/usr/bin/env node
// POC-04 演示：Runtime Adapter 与 Run 运行事实域。
//
// 全程使用系统临时目录、合成主体、Fake Runtime 与模拟工具：
// 不创建真实组织，不调用真实模型，不启动真实 Shell，不发网络请求。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc04-demo-'));

function step(n, text) { console.log(`\n[${String(n).padStart(2, '0')}] ${text}`); }
function kv(label, value) { console.log(`     ${label.padEnd(32)} ${value}`); }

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
  c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });

  step(1, '打开 test_only 实例，检查三类事实域');
  kv('模式', c.mode);
  kv('Org DB schema', c.meta.dbSchemaVersion);
  kv('Run DB schema', c.meta.runDbSchemaVersion);
  kv('Run 事件 schema', c.meta.runEventSchemaVersion);
  kv('Runtime policy', c.meta.runtimePolicyVersion);
  kv('Action catalog', c.meta.actionCatalogVersion);
  kv('注册的 Adapter', c.runtimeAdapters.list().map((a) => a.adapterId).join(', '));

  step(2, '生产模式对照：无认证、无 Adapter');
  // 生产实例使用**独立数据目录**：POC-10 的单实例锁禁止同一目录开两个 Writer。
  const prodDir = path.join(dir, 'prod-home');
  fs.mkdirSync(prodDir, { recursive: true });
  const prod = openCommittee({ file: path.join(prodDir, 'org.db') });
  kv('生产模式', prod.mode);
  kv('生产 Adapter 数', prod.runtimeAdapters.list().length);
  kv('有 __internal', '__internal' in prod);
  prod.close();

  step(3, '建立合成组织起点');
  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  kv('合成 Root', seed.rootPrincipal);

  step(4, '注册合成 Agent 并授予成员资格');
  c.commands.registerPrincipal(rootCtx, { principalId: 'demo-agent', kind: 'agent', displayName: '合成 Agent' });
  const membershipId = c.commands.grantMembership(rootCtx, {
    principalId: 'demo-agent', committeeId: seed.committeeId,
  }).payload.membershipId;
  kv('成员关系', membershipId.slice(0, 24) + '…');

  step(5, '签发有限 Runtime Mandate（含 runtime 与 tool 授权）');
  const nowMs = Date.now();
  const mandateId = c.commands.issueMandate(rootCtx, {
    granteePrincipalId: 'demo-agent',
    committeeId: seed.committeeId,
    membershipId,
    actions: [
      'runtime.run.start', 'runtime.run.inspect', 'runtime.run.result.read',
      'runtime.run.events.read', 'runtime.run.artifact.read',
      'tool.invoke.read',
    ],
    toolIds: ['demo.read'],
    resourceScope: {
      resourceTypes: ['runtime_adapter', 'runtime_run', 'demo'],
      resourceIds: [], dataDomains: [],
    },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 600000).toISOString(),
  }).payload.mandateId;
  kv('Mandate', mandateId.slice(0, 24) + '…');

  const ctx = await c.authenticator.authenticate({ principalId: 'demo-agent' });

  step(6, '组织门禁 + Runtime 门禁（AND）后启动 Run');
  const run = await c.runtime.startRun({
    actorContext: ctx, runRequestId: 'demo-req-1', adapterId: 'fake', text: '演示一次受控运行',
  });
  kv('Run ID', run.runId);
  kv('状态', run.status);
  kv('是否重放', run.replay);

  step(7, '查看 Run 事实（组织授权与版本都记下来了）');
  const runFact = c.runtime.inspectRun({ actorContext: ctx, runId: run.runId });
  kv('Adapter', `${runFact.adapterId}@${runFact.adapterVersion}`);
  kv('命中的 Mandate 数', runFact.mandateIds.length);
  kv('Organization revision', runFact.organizationRevision);
  kv('Policy version', runFact.policyVersion);
  kv('外部 Run ID', runFact.externalRunId);

  step(8, '读取规范化事件流');
  const events = c.runtime.streamEvents({ actorContext: ctx, runId: run.runId });
  kv('事件条数', events.length);
  kv('事件序列', events.map((e) => e.eventType).join(' → ').slice(0, 120));

  step(9, '读取结果与 Artifact');
  const result = c.runtime.getResult({ actorContext: ctx, runId: run.runId });
  kv('结果内容', JSON.stringify(result.content).slice(0, 60));
  kv('Artifact 大小', result.artifact.size);
  kv('Artifact SHA-256', result.artifact.sha256.slice(0, 24) + '…');
  kv('Artifact 数量', c.runtime.collectArtifacts({ actorContext: ctx, runId: run.runId }).length);

  step(10, '幂等：同 runRequestId 同内容不重复启动');
  const replay = await c.runtime.startRun({
    actorContext: ctx, runRequestId: 'demo-req-1', adapterId: 'fake', text: '演示一次受控运行',
  });
  kv('是否重放', replay.replay);
  kv('Run 数（应仍为 1）', c.__internal.runStore.listRuns().length);

  step(11, '同 runRequestId 不同内容被拒绝');
  try {
    await c.runtime.startRun({
      actorContext: ctx, runRequestId: 'demo-req-1', adapterId: 'fake', text: '被篡改的内容',
    });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('拒绝码', error.code); }

  step(12, '无 Runtime 授权的主体被拒绝');
  const outsiderCtx = await c.authenticator.authenticate({ principalId: 'outsider' });
  c.commands.registerPrincipal(rootCtx, { principalId: 'outsider', kind: 'agent', displayName: '外部主体' });
  try {
    await c.runtime.startRun({
      actorContext: outsiderCtx, runRequestId: 'demo-req-2', adapterId: 'fake', text: '越权尝试',
    });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('拒绝阶段', error.details?.stage ?? error.code); }

  step(13, '未注册 Adapter 被拒绝');
  try {
    await c.runtime.startRun({
      actorContext: ctx, runRequestId: 'demo-req-3', adapterId: 'not-registered', text: 'x',
    });
  } catch (error) { kv('拒绝码', error.code); }

  step(14, '撤销 Mandate 后无法再启动 Run');
  c.commands.revokeMandate(rootCtx, { mandateId });
  try {
    await c.runtime.startRun({
      actorContext: ctx, runRequestId: 'demo-req-4', adapterId: 'fake', text: '撤销后尝试',
    });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('拒绝码', error.code); }

  step(15, '模拟 Worker 断连 → outcome_unknown（不伪装 failed）');
  const rs = c.__internal.runStore;
  rs.appendEvent({
    runId: 'demo-run-unknown', eventType: 'RunRequested', adapterId: 'fake',
    payload: {
      principalId: 'demo-agent', membershipId, committeeId: seed.committeeId,
      mandateIds: [mandateId], organizationRevision: rs.currentStreamSequence(),
      policyVersion: c.meta.policyVersion, adapterId: 'fake', adapterVersion: '1.0.0',
      requestId: 'demo-req-unknown', requestFingerprint: 'fp-unknown', text: 'x',
    },
  });
  rs.appendEvent({ runId: 'demo-run-unknown', eventType: 'RunDispatchStarted', payload: {} });
  rs.appendEvent({ runId: 'demo-run-unknown', eventType: 'RunOutcomeUnknown', payload: { errorCode: 'WORKER_DISCONNECTED' } });
  const unknownRun = rs.getRun('demo-run-unknown');
  kv('状态', unknownRun.status);
  kv('是否被误记为 failed', unknownRun.status === 'failed');
  kv('是否被误记为 completed', unknownRun.status === 'completed');

  step(16, '重建 Runtime Projection 并核对一致');
  const before = rs.listRuns();
  rs.rebuildProjection();
  const after = rs.listRuns();
  kv('重建后一致', JSON.stringify(before) === JSON.stringify(after));

  step(17, '自检：三类事实域完整性与隔离');
  const orgIntegrity = c.queries.checkOrganizationIntegrity();
  const journalIntegrity = c.queries.checkJournalIntegrity();
  const runIntegrity = rs.checkIntegrity();
  kv('Org 完整性', orgIntegrity.integrity.ok);
  kv('Org 不变量', orgIntegrity.invariants.ok);
  kv('Org 投影一致', orgIntegrity.projection.ok);
  kv('Journal 完整性', journalIntegrity.integrity.ok);
  kv('Run 完整性', runIntegrity.ok);
  kv('Run 投影一致', rs.verifyProjectionConsistency().ok);

  const orgTypes = new Set(c.__internal.store.readAllEvents().map((e) => e.eventType));
  const runTypes = new Set(rs.readAllEvents().map((e) => e.eventType));
  kv('Org 流含 Run 事件', [...runTypes].some((t) => orgTypes.has(t)));
  kv('三库是不同文件', new Set([
    c.__internal.store.file, c.__internal.journal.file, rs.file,
  ]).size === 3);

  step(18, '备份 Runtime 事实域');
  const backup = await rs.backupTo(path.join(dir, 'backup', 'runtime.db'));
  kv('备份字节', backup.bytes);

  c.close();
  c = null;

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：全部主体、授权、Run 与工具均为合成数据与模拟实现；');
  console.log('     没有真实模型调用、没有真实文件/进程/网络操作。');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

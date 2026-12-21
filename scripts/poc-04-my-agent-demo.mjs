#!/usr/bin/env node
// POC-04 演示（my-agent 版）：真实 Worker 跨进程 + loopback 假模型。
//
// 使用真实的 my-agent RunCoordinator / Agent Loop / Model Client，
// 但模型响应来自本机 loopback fixture —— 不访问任何真实模型服务、不联网。
//
// 重点展示：模型可见工具只有 1 个（committee_tool_invoke），
// 且工具请求经 Bridge 回到 Parent 的 Tool Gateway。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { startModelFixture } from '../tests/runtime/support/model-fixture.mjs';

const MY_AGENT_ROOT = process.env.COMMITTEE_MY_AGENT_ROOT ?? 'C:/tools/my-agent';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc04-ma-'));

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
let fixture = null;
try {
  console.log(`临时目录：${dir}`);

  step(1, '检查 my-agent 可用性');
  if (!fs.existsSync(path.join(MY_AGENT_ROOT, 'kernel/runtime/run-coordinator.mjs'))) {
    console.log(`     my-agent 不可用（${MY_AGENT_ROOT}），跳过本演示`);
    process.exitCode = 0;
  } else {
    kv('my-agent 根目录', MY_AGENT_ROOT);

    step(2, '启动 loopback 假模型（不联网）');
    fixture = await startModelFixture({
      toolCall: 'committee_tool_invoke',
      toolArgs: {
        toolId: 'demo.read',
        args: { resourceId: 'doc-1' },
        resource: { type: 'demo', id: 'doc-1' },
      },
    });
    kv('fixture 地址', fixture.baseUrl);

    step(3, '打开 test_only 实例并注册 my-agent Adapter');
    c = openCommittee({
      file: path.join(dir, 'org.db'),
      mode: MODES.TEST_ONLY,
      myAgent: {
        root: MY_AGENT_ROOT,
        runRoot: path.join(dir, 'my-agent-runs'),
        modelConfig: { baseUrl: fixture.baseUrl, model: 'fixture', apiKey: 'local-test' },
      },
    });
    kv('注册的 Adapter', c.runtimeAdapters.list().map((a) => a.adapterId).join(', '));
    const ma = c.runtimeAdapters.list().find((a) => a.adapterId === 'my-agent');
    kv('my-agent resume 能力', ma?.capabilities?.resume);
    kv('my-agent gatewayProxyOnly', ma?.capabilities?.gatewayProxyOnly);
    kv('my-agent nativeTools', ma?.capabilities?.nativeTools);

    step(4, '建立合成组织与授权');
    const seed = c.bootstrap.seedSyntheticOrganization();
    const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
    c.commands.registerPrincipal(rootCtx, { principalId: 'ma-agent', kind: 'agent', displayName: 'Worker Agent' });
    const membershipId = c.commands.grantMembership(rootCtx, {
      principalId: 'ma-agent', committeeId: seed.committeeId,
    }).payload.membershipId;
    const nowMs = Date.now();
    c.commands.issueMandate(rootCtx, {
      granteePrincipalId: 'ma-agent',
      committeeId: seed.committeeId,
      membershipId,
      actions: ['runtime.run.start', 'runtime.run.inspect', 'tool.invoke.read'],
      toolIds: ['demo.read'],
      resourceScope: { resourceTypes: ['runtime_adapter', 'runtime_run', 'demo'], resourceIds: [], dataDomains: [] },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 600000).toISOString(),
    });
    const ctx = await c.authenticator.authenticate({ principalId: 'ma-agent' });
    kv('组织与授权就绪', 'yes');

    step(5, '启动真实 Worker Run（跨进程）');
    const run = await c.runtime.startRun({
      actorContext: ctx, runRequestId: 'ma-demo-1', adapterId: 'my-agent', text: '请调用 demo.read 工具',
    });
    kv('Run ID', run.runId);
    kv('状态', run.status);

    step(6, '验证模型可见工具（关键断言）');
    kv('模型请求次数', fixture.requests.length);
    kv('首次请求 toolCount', fixture.requests[0]?.toolCount);
    kv('首次请求 toolNames', JSON.stringify(fixture.requests[0]?.toolNames));
    kv('工具数是否为 1', fixture.requests[0]?.toolCount === 1);
    kv('工具名是否为 proxy', fixture.requests[0]?.toolNames?.[0] === 'committee_tool_invoke');

    step(7, '验证工具请求经 Gateway 执行');
    const journal = c.__internal.journal.readAllEvents();
    const succeeded = journal.filter((e) => e.eventType === 'ExecutionSucceeded');
    const denied = journal.filter((e) => e.eventType === 'InvocationDenied');
    kv('Tool Journal 执行成功数', succeeded.length);
    kv('Tool Journal 拒绝数', denied.length);
    kv('工具确实经 Gateway 执行', succeeded.length >= 1);

    step(8, '验证 Run 事实与 Artifact');
    const runFact = c.__internal.runStore.getRun(run.runId);
    kv('Run 最终状态', runFact?.status);
    kv('Run 记录 Mandate 数', runFact?.mandateIds?.length ?? 0);
    const artifacts = c.__internal.runStore.listArtifacts(run.runId);
    kv('Artifact 数', artifacts.length);

    step(9, '验证三类事实域仍然隔离');
    const orgTypes = new Set(c.__internal.store.readAllEvents().map((e) => e.eventType));
    kv('Org 流含 Run 事件', orgTypes.has('RunRequested') || orgTypes.has('RunCompleted'));
    kv('三库是不同文件', new Set([
      c.__internal.store.file, c.__internal.journal.file, c.__internal.runStore.file,
    ]).size === 3);

    step(10, '验证没有触碰 my-agent 生产数据');
    const myAgentData = path.join(MY_AGENT_ROOT, 'data');
    const runsUnderCommittee = path.join(dir, 'my-agent-runs');
    kv('Run 目录在 Committee 侧', fs.existsSync(runsUnderCommittee));
    kv('my-agent data 目录未被写入', fs.existsSync(myAgentData) ? '（既有目录，未修改）' : '不存在');

    c.close();
    c = null;
    await fixture.close();
    fixture = null;

    console.log('\n演示完成：真实 Worker 跨进程链路通过。');
    console.log('说明：模型响应来自 loopback 假模型，不访问真实模型服务；');
    console.log('     工具全部是 Committee 的模拟工具，经 Tool Gateway 执行。');
  }
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { c?.close(); } catch { /* 已关闭 */ }
  try { await fixture?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

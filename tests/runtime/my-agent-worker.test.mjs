// MyAgent Worker 跨进程集成测试（POC-04）。
//
// 这是本阶段最关键的测试：用**真实**的 my-agent RunCoordinator / Agent Loop /
// Model Client，通过 loopback fixture 提供模型响应，验证：
//   1. 模型可见工具列表严格只有 1 个，且名字是 committee_tool_invoke。
//   2. 工具请求真的经 Bridge 回到 Parent，再由 Parent 决定如何处理。
//   3. 没有任何原生工具（read/write/edit/process_run/child_run/mcp__*）暴露给模型。
//
// 不访问真实模型服务、不联网、不碰 my-agent 生产数据。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startModelFixture } from './support/model-fixture.mjs';
import { attestMyAgent } from '../../src/runtime/adapters/my-agent/my-agent-identity.mjs';

const MY_AGENT_ROOT = 'C:/tools/my-agent';
// 用本文件位置推导，避免依赖 cwd（node --test 可能在不同目录运行）。
// 注意：Windows 上不能用 URL.pathname（会得到 /C:/... 这种带盘符前缀的形式）。
const WORKER_PATH = fileURLToPath(new URL('../../src/runtime/bridge/worker.mjs', import.meta.url));

function hasMyAgent() {
  return fs.existsSync(path.join(MY_AGENT_ROOT, 'kernel/runtime/run-coordinator.mjs'));
}

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 启动 Worker 并完成握手，返回 { child, send, messages, waitForType, close }。 */
function startWorker(t, { myAgentRoot = MY_AGENT_ROOT } = {}) {
  const child = spawn(process.execPath, [WORKER_PATH], {
    cwd: process.cwd(), shell: false, windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, COMMITTEE_MY_AGENT_ROOT: myAgentRoot },
  });
  const messages = [];
  const stderrChunks = [];
  let buffer = '';
  const waiters = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        try {
          const msg = JSON.parse(line);
          messages.push(msg);
          for (const w of [...waiters]) {
            if (w.type === msg.type) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
          }
        } catch {
          messages.push({ type: '__NON_JSON__', raw: line.slice(0, 100) });
        }
      }
      idx = buffer.indexOf('\n');
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => stderrChunks.push(c));

  function send(msg) {
    child.stdin.write(`${JSON.stringify({
      protocolVersion: 1,
      messageId: `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      requestId: null,
      ...msg,
    })}\n`);
  }

  function waitForType(type, timeoutMs = 20000) {
    const existing = messages.find((m) => m.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 ${type} 超时`)), timeoutMs);
      waiters.push({ type, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }

  t.after(() => { try { child.kill(); } catch { /* 忽略 */ } });

  return { child, send, messages, waitForType, stderr: () => stderrChunks.join('') };
}

test('MA1：模型可见工具严格只有 committee_tool_invoke', { skip: !hasMyAgent() && 'my-agent 不可用' }, async (t) => {
  const dir = tmp(t, 'committee-ma1-');
  const fixture = await startModelFixture({
    toolCall: 'committee_tool_invoke',
    toolArgs: { toolId: 'demo.read', args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' } },
  });
  t.after(() => fixture.close());

  const w = startWorker(t);
  w.send({ type: 'bridge.hello', runId: null, payload: {} });
  await w.waitForType('bridge.ready');

  w.send({
    type: 'run.start',
    runId: 'run-ma1',
    payload: {
      proof: 'proof-ma1',
      text: '请调用工具',
      memberDir: dir,
      sessionId: 'sess-ma1',
      modelConfig: { baseUrl: fixture.baseUrl, model: 'fixture', apiKey: 'local-test' },
    },
  });

  // 等 Worker 发出工具请求（说明 Agent Loop 已把 proxy 工具交给模型并被执行）
  const toolReq = await w.waitForType('bridge.tool.request', 25000);
  assert.equal(toolReq.payload.toolId, 'demo.read');

  // 断言模型侧看到的工具列表
  assert.ok(fixture.requests.length > 0, 'fixture 应至少收到一次模型请求');
  const first = fixture.requests[0];
  assert.equal(first.toolCount, 1, `模型可见工具数量必须为 1，实际 ${first.toolCount}`);
  assert.deepEqual(first.toolNames, ['committee_tool_invoke']);

  // 断言没有任何原生工具泄漏
  const forbidden = [
    'read', 'write', 'edit', 'glob', 'find', 'grep', 'process_run',
    'search_sessions', 'remember', 'child_run', 'execution_context_read',
  ];
  for (const name of forbidden) {
    assert.equal(first.toolNames.includes(name), false, `不应暴露原生工具 ${name}`);
  }
  for (const name of first.toolNames) {
    assert.equal(name.startsWith('mcp__'), false, `不应暴露 MCP 工具 ${name}`);
  }
});

test('MA2：工具请求经 Bridge 回到 Parent，Parent 结果回传给模型', { skip: !hasMyAgent() && 'my-agent 不可用' }, async (t) => {
  const dir = tmp(t, 'committee-ma2-');
  const fixture = await startModelFixture({
    toolCall: 'committee_tool_invoke',
    toolArgs: { toolId: 'demo.read', args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' } },
  });
  t.after(() => fixture.close());

  const w = startWorker(t);
  w.send({ type: 'bridge.hello', runId: null, payload: {} });
  await w.waitForType('bridge.ready');

  let parentSawRequest = null;
  w.send({
    type: 'run.start',
    runId: 'run-ma2',
    payload: {
      proof: 'proof-ma2',
      text: '请调用工具',
      memberDir: dir,
      sessionId: 'sess-ma2',
      modelConfig: { baseUrl: fixture.baseUrl, model: 'fixture', apiKey: 'local-test' },
    },
  });

  const toolReq = await w.waitForType('bridge.tool.request', 25000);
  parentSawRequest = toolReq.payload;
  assert.equal(parentSawRequest.toolId, 'demo.read');
  assert.equal(parentSawRequest.proof, 'proof-ma2', '工具请求必须带 Run Proof');
  assert.equal(parentSawRequest.runId, 'run-ma2');

  // Parent 回一个结果
  w.send({
    type: 'bridge.tool.response',
    runId: 'run-ma2',
    payload: {
      requestId: parentSawRequest.requestId,
      ok: true,
      result: { ok: true, simulated: true, content: 'parent-side result' },
    },
  });

  // 模型应收到工具结果并发起第二轮（fixture 第二轮返回最终文本）
  await new Promise((r) => setTimeout(r, 3000));
  assert.ok(fixture.requests.length >= 2, `应至少两次模型请求（含工具结果轮），实际 ${fixture.requests.length}`);
});

test('MA3：Worker 自报的身份字段不被 Parent 采纳', { skip: !hasMyAgent() && 'my-agent 不可用' }, async (t) => {
  const dir = tmp(t, 'committee-ma3-');
  const fixture = await startModelFixture({
    toolCall: 'committee_tool_invoke',
    toolArgs: { toolId: 'demo.read', args: { resourceId: 'doc-1' }, resource: { type: 'demo', id: 'doc-1' } },
  });
  t.after(() => fixture.close());

  const w = startWorker(t);
  w.send({ type: 'bridge.hello', runId: null, payload: {} });
  await w.waitForType('bridge.ready');

  w.send({
    type: 'run.start',
    runId: 'run-ma3',
    payload: {
      proof: 'proof-ma3',
      text: '请调用工具',
      memberDir: dir,
      sessionId: 'sess-ma3',
      // Worker 侧不提供任何身份字段；即使提供了，Parent 也不该用
      principalId: 'attacker-root',
      membershipId: 'fake-membership',
      mandateIds: ['fake-mandate'],
      modelConfig: { baseUrl: fixture.baseUrl, model: 'fixture', apiKey: 'local-test' },
    },
  });

  const toolReq = await w.waitForType('bridge.tool.request', 25000);
  // 协议里只带 proof 与 runId；不带 principalId / mandateIds
  assert.equal(toolReq.payload.principalId, undefined, '工具请求不得携带 Worker 自报 principalId');
  assert.equal(toolReq.payload.mandateIds, undefined, '工具请求不得携带 Worker 自报 mandateIds');
  assert.equal(toolReq.payload.committeeId, undefined, '工具请求不得携带 Worker 自报 committeeId');
});

test('MA4：身份核验记录 gitHead 与源码指纹', { skip: !hasMyAgent() && 'my-agent 不可用' }, () => {
  const att = attestMyAgent({ root: MY_AGENT_ROOT });
  assert.equal(att.adapterId, 'my-agent');
  assert.equal(att.packageName, 'my-agent');
  assert.match(att.gitHead ?? '', /^[0-9a-f]{40}$/);
  assert.ok(Object.keys(att.fingerprints).length >= 2);
  assert.match(att.configurationFingerprint, /^[0-9a-f]{64}$/);
});

test('MA5：非法 my-agent 根目录被拒绝', () => {
  assert.throws(() => attestMyAgent({ root: 'C:/definitely/not/here' }),
    (e) => e.code === 'RUNTIME_ADAPTER_IDENTITY_UNTRUSTED');
});

test('MA6：Worker 协议版本错误被拒绝', { skip: !hasMyAgent() && 'my-agent 不可用' }, async (t) => {
  const w = startWorker(t);
  w.child.stdin.write(`${JSON.stringify({ protocolVersion: 99, messageId: 'x', type: 'bridge.hello', payload: {} })}\n`);
  // Worker 应回 bridge.error 而不是崩溃
  const err = await w.waitForType('bridge.error', 10000);
  assert.ok(err.payload.errorCode);
});

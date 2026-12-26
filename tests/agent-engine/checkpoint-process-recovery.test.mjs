// POC-12.5：真正跨进程 Agent Loop 崩溃恢复（独立子进程 + 真实 SQLite Store/Journal）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAgentSessionStore, createCheckpointManager } from '../../src/agent-engine/index.mjs';
import { openToolJournal } from '../../src/execution/tool-journal.mjs';

const WORKER = path.join(import.meta.dirname, 'support', 'agent-process-worker.mjs');
const BUILD = 'b'.repeat(64);

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function specFor(dir, over = {}) {
  return {
    runId: 'run-proc-1',
    sessionId: 'session-run-proc-1',
    engineBuildHash: BUILD,
    agent: { principalId: 'agent-1', committeeId: 'c1', membershipId: 'm1' },
    task: { objective: '跨进程恢复任务', workId: null, allowedSources: [], allowedTools: ['knowledge.read'] },
    tools: ['knowledge.read'],
    modelResponses: [
      JSON.stringify({ type: 'tool_call', toolId: 'knowledge.read', args: { path: 'a.md' }, callId: 'call-1' }),
      JSON.stringify({ type: 'final', text: '跨进程恢复完成' }),
    ],
    ...over,
  };
}

function runChild(dir, { mode, spec, fault = null }) {
  const specFile = path.join(dir, `spec-${mode}-${fault ?? 'none'}.json`);
  const outFile = path.join(dir, `out-${mode}-${fault ?? 'none'}.json`);
  fs.writeFileSync(specFile, JSON.stringify(spec));
  const r = spawnSync(process.execPath, [
    WORKER, '--db', path.join(dir, 'agent.db'), '--journal', path.join(dir, 'journal.db'),
    '--mode', mode, '--spec', specFile, '--fault', fault ?? 'none', '--out', outFile,
    '--log', path.join(dir, 'calls.log'),
  ], { encoding: 'utf8', timeout: 60000 });
  const out = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null;
  return { code: r.status, out, stderr: r.stderr };
}

function readLog(dir) {
  const f = path.join(dir, 'calls.log');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('PR1：参考执行（无故障）与故障恢复结果一致（action_persisted 崩溃点）', (t) => {
  // 参考执行
  const refDir = tmp(t, 'proc-ref-');
  const ref = runChild(refDir, { mode: 'run', spec: specFor(refDir) });
  assert.equal(ref.code, 0);
  assert.equal(ref.out.status, 'completed');
  assert.equal(ref.out.text, '跨进程恢复完成');
  assert.equal(ref.out.modelCallsThisProcess, 2);
  assert.equal(ref.out.toolCallsThisProcess, 1);

  // 故障：第一次模型返回 Tool Call 且 Action 已持久化后崩溃
  const dir = tmp(t, 'proc-action-');
  const spec = specFor(dir);
  const crashed = runChild(dir, { mode: 'run', spec, fault: 'action_persisted' });
  assert.equal(crashed.code, 99, '子进程应在 action_persisted 崩溃点退出');
  const log1 = readLog(dir);
  assert.equal(log1.filter((x) => x.kind === 'model_call').length, 1, '崩溃前只调用一次模型');

  // 父进程重新打开 Store：CheckpointManager 必须给出真实可恢复计划
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  const manager = createCheckpointManager({ store, engineBuildHash: BUILD });
  const restored = manager.restoreSession({ sessionId: spec.sessionId, runStatus: 'running', runtimeFacts: { originalDeadlineAt: Date.now() + 60000 } });
  assert.equal(restored.mode, 'resume', JSON.stringify(restored.reasons));
  assert.equal(restored.resumeFrom.pendingAction.action.type, 'tool_call');
  assert.equal(restored.resumeFrom.pendingAction.requestId, 'mreq-run-proc-1-1');
  store.close();

  // 子进程从 Checkpoint 恢复：不重复模型请求（Action 已持久化）
  const resumed = runChild(dir, { mode: 'resume', spec });
  assert.equal(resumed.code, 0, JSON.stringify(resumed.out) + resumed.stderr);
  assert.equal(resumed.out.status, 'completed');
  assert.equal(resumed.out.text, ref.out.text, '恢复结果必须与无故障参考执行一致');
  assert.equal(resumed.out.modelCallsThisProcess, 1, '恢复后只请求第二次模型，不重发已结算的第一次');
  assert.equal(resumed.out.toolCallsThisProcess, 1, 'Tool 尚未派发，恢复后正常执行一次');
  const log2 = readLog(dir);
  assert.equal(log2.filter((x) => x.kind === 'model_call').length, 2);
  assert.equal(log2.filter((x) => x.kind === 'tool_call').length, 1);
});

test('PR2：Tool Journal 已成功但 Checkpoint 未写入 → 恢复从 Journal 对账，不重复执行 Tool', (t) => {
  const dir = tmp(t, 'proc-journal-');
  const spec = specFor(dir);
  const crashed = runChild(dir, { mode: 'run', spec, fault: 'after_tool_journal' });
  assert.equal(crashed.code, 98);
  assert.equal(readLog(dir).filter((x) => x.kind === 'tool_call').length, 1);

  const journalBefore = openToolJournal({ file: path.join(dir, 'journal.db') });
  const invBefore = journalBefore.listInvocations({ limit: 100 }).filter((i) => i.status === 'succeeded');
  assert.equal(invBefore.length, 1);
  journalBefore.close();

  const resumed = runChild(dir, { mode: 'resume', spec });
  assert.equal(resumed.code, 0, JSON.stringify(resumed.out) + resumed.stderr);
  assert.equal(resumed.out.status, 'completed');
  assert.equal(resumed.out.text, '跨进程恢复完成');
  assert.equal(resumed.out.toolCallsThisProcess, 0, `Journal 已有成功结果，不得重复执行 Tool：${JSON.stringify(readLog(dir))}`);
  assert.equal(resumed.out.modelCallsThisProcess, 1, '只需请求第二次模型');
  const log = readLog(dir);
  assert.equal(log.filter((x) => x.kind === 'tool_call').length, 1, 'Tool 总共只执行一次');
});

test('PR3：Tool 已派发但结果未知（Journal started）→ Quarantine，不自动恢复', (t) => {
  const dir = tmp(t, 'proc-tool-unknown-');
  const spec = specFor(dir);
  const crashed = runChild(dir, { mode: 'run', spec, fault: 'after_tool_started' });
  assert.equal(crashed.code, 94);
  const resumed = runChild(dir, { mode: 'resume', spec });
  assert.equal(resumed.code, 0, JSON.stringify(resumed.out) + resumed.stderr);
  assert.equal(resumed.out.status, 'quarantine');
  assert.ok(resumed.out.reasons.includes('TOOL_JOURNAL_UNSETTLED') || resumed.out.reasons.includes('PENDING_TOOL_INVOCATIONS'));
  assert.equal(resumed.out.modelCallsThisProcess ?? 0, 0);
  assert.equal(readLog(dir).filter((x) => x.kind === 'tool_call').length, 1);
});

test('PR4：模型已派发未结算（after_model_dispatch）→ Quarantine，不重发模型请求', (t) => {
  const dir = tmp(t, 'proc-model-unknown-');
  const spec = specFor(dir);
  const crashed = runChild(dir, { mode: 'run', spec, fault: 'after_model_dispatch' });
  assert.equal(crashed.code, 95);
  const resumed = runChild(dir, { mode: 'resume', spec });
  assert.equal(resumed.out.status, 'quarantine');
  assert.ok(resumed.out.reasons.includes('UNSETTLED_MODEL_REQUESTS') || resumed.out.reasons.includes('MODEL_TURN_DISPATCH_STARTED'));
  assert.equal(readLog(dir).filter((x) => x.kind === 'model_call').length, 1, '模型请求不得重发');
});

test('PR5：before_tool_call 崩溃 → 恢复后使用稳定 invocationId 只执行一次 Tool', (t) => {
  const dir = tmp(t, 'proc-before-tool-');
  const spec = specFor(dir);
  const crashed = runChild(dir, { mode: 'run', spec, fault: 'before_tool_call' });
  assert.equal(crashed.code, 96);
  const resumed = runChild(dir, { mode: 'resume', spec });
  assert.equal(resumed.code, 0, JSON.stringify(resumed.out) + resumed.stderr);
  assert.equal(resumed.out.status, 'completed');
  assert.equal(resumed.out.toolCallsThisProcess, 1);
  const log = readLog(dir);
  const toolCalls = log.filter((x) => x.kind === 'tool_call');
  assert.equal(toolCalls.length, 1);
  assert.match(toolCalls[0].invocationId, /^inv-run-proc-1-[0-9a-f]{16}$/);
});

test('PR6：Checkpoint 被篡改 / Engine Build 不一致 → Quarantine', (t) => {
  const dir = tmp(t, 'proc-tamper-');
  const spec = specFor(dir);
  const crashed = runChild(dir, { mode: 'run', spec, fault: 'action_persisted' });
  assert.equal(crashed.code, 99);
  const store = openAgentSessionStore({ file: path.join(dir, 'agent.db') });
  store.__rawDatabaseForTests.exec('DROP TRIGGER agent_checkpoint_no_update');
  store.__rawDatabaseForTests.exec(`UPDATE agent_checkpoint SET conversation_snapshot_json = '[]'`);
  store.close();
  const resumed = runChild(dir, { mode: 'resume', spec });
  assert.equal(resumed.out.status, 'quarantine');
  assert.ok(resumed.out.reasons.some((r) => r.includes('SNAPSHOT_HASH_MISMATCH') || r.includes('CONVERSATION_HASH_MISMATCH')));
  // Engine Build 不一致
  const dir2 = tmp(t, 'proc-build-');
  const spec2 = specFor(dir2);
  runChild(dir2, { mode: 'run', spec: spec2, fault: 'action_persisted' });
  const resumed2 = runChild(dir2, { mode: 'resume', spec: { ...spec2, engineBuildHash: 'c'.repeat(64) } });
  assert.equal(resumed2.out.status, 'quarantine');
  assert.ok(resumed2.out.reasons.includes('ENGINE_BUILD_MISMATCH'));
});

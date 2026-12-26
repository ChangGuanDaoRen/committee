// POC-12.9：Tool Evidence 截断、1000+ 全量读取、Result Hash 与损坏 JSON fail-closed。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openWorkStore } from '../../../src/knowledge/work/work-store.mjs';
import { createWorkService } from '../../../src/knowledge/work/work-service.mjs';
import { openToolJournal } from '../../../src/execution/tool-journal.mjs';

function sha(t) { return crypto.createHash('sha256').update(String(t), 'utf8').digest('hex'); }
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-evidence-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}
const DOC = 'content-1';
const noRequestCollector = {
  collect: () => ({
    status: 'no_requests', conflicts: [], ledgerStatus: 'missing', sessionStatus: 'ok', eventsStatus: 'ok',
    unavailableSources: [], settlementsAvailable: false, ledgerVersion: null,
    ledgerRequestCount: 0, modelTurnCount: 0, eventRequestCount: 0, records: [],
  }),
};

async function harness(t, lookup) {
  const dir = tmp(t);
  const store = openWorkStore({ file: path.join(dir, 'work.db') });
  t.after(() => { try { store.close(); } catch {} });
  const svc = createWorkService({
    store,
    getRunStatus: (runId) => ({ runId, status: 'completed', principalId: 'p1', committeeId: 'c1', engineBuildHash: 'e'.repeat(64), available: true }),
    toolInvocationLookup: lookup,
    modelEvidenceCollector: noRequestCollector,
  });
  const work = svc.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 'tool-evidence', createdBy: 'p1', allowedSourceIds: ['s1'],
  });
  svc.setContextManifest({ workId: work.workId, sources: [{ sourceId: 's1', relativePath: 'a.md', contentHash: sha(DOC), title: 'a' }] });
  svc.prepare({ workId: work.workId });
  svc.linkRun({ workId: work.workId, runId: 'run-1' });
  const finalize = () => svc.finalizeEvidence({
    workId: work.workId,
    authorizeSource: async () => ({ outcome: 'allow', decisionId: 'dec-1' }),
    readSource: async () => ({ content: DOC }),
  });
  return { store, svc, work, finalize };
}

function inv(i, over = {}) {
  return {
    runId: 'run-1', invocationId: `inv-run-1-${i}`, toolId: 'knowledge.read', outcome: 'succeeded',
    authorizationDecisionRef: 'dec-1', permitId: 'permit-1', permitConsumed: true, requestFingerprint: 'fp-1',
    resultRef: `tool-result:inv-run-1-${i}:abcd`, resultHash: 'a'.repeat(64), resultState: 'available',
    startedAt: '2026-12-22T00:00:00.000Z', finishedAt: '2026-12-22T00:00:01.000Z', ...over,
  };
}

test('TE1：显式 truncated:true / complete:false 使 Tool Evidence 不可用并拒绝 Review', async (t) => {
  for (const shape of [
    { invocations: [inv(1)], truncated: true },
    { invocations: [inv(1)], complete: false },
  ]) {
    const env = await harness(t, () => shape);
    const ev = await env.finalize();
    assert.equal(ev.snapshot.toolEvidenceTruncated, true);
    assert.equal(ev.snapshot.toolEvidenceAvailable, false);
    assert.throws(() => env.svc.submitForReview({ workId: env.work.workId, evidence: ev }), (e) => e.code === 'WORK_EVIDENCE_INVALID');
  }
});

test('TE2：完整读取 1001 条 Invocation 不按数量误判截断且完整统计', async (t) => {
  const all = Array.from({ length: 1001 }, (_, i) => inv(i));
  const env = await harness(t, () => all);
  const ev = await env.finalize();
  assert.equal(ev.snapshot.toolEvidenceTruncated, false);
  assert.equal(ev.snapshot.toolEvidenceAvailable, true);
  assert.equal(ev.snapshot.toolInvocations.length, 1001);
  assert.equal(ev.snapshot.toolInvocations.at(-1).invocationId, 'inv-run-1-1000');
  const review = env.svc.submitForReview({ workId: env.work.workId, evidence: ev });
  assert.equal(review.status, 'review_required');
});

test('TE3：Succeeded Invocation 无有效 Result Hash 时拒绝 Review', async (t) => {
  const env = await harness(t, () => [inv(1, { resultHash: null, resultRef: null, resultState: 'missing' })]);
  const ev = await env.finalize();
  assert.throws(() => env.svc.submitForReview({ workId: env.work.workId, evidence: ev }), (e) => e.code === 'WORK_EVIDENCE_INVALID');
});

test('TE4：Tool Journal 从真实 result_json 计算 Hash/Ref；Rebuild 后一致；正文不进入 Evidence', async (t) => {
  const dir = tmp(t);
  const journal = openToolJournal({ file: path.join(dir, 'journal.db') });
  t.after(() => { try { journal.close(); } catch {} });
  const invId = 'inv-run-1-real';
  journal.appendEvents([
    { eventId: 'e1', invocationId: invId, eventType: 'InvocationReceived', occurredAt: new Date().toISOString(), payload: { toolId: 'knowledge.read', principalId: 'p1', action: 'tool.invoke.read', riskLevel: 'low' } },
    { eventId: 'e2', invocationId: invId, eventType: 'ExecutionSucceeded', occurredAt: new Date().toISOString(), payload: { result: { secret: 'raw-body', n: 1 } } },
  ]);
  const before = journal.listAllInvocations().find((x) => x.invocationId === invId);
  assert.equal(typeof before.resultHash, 'string');
  assert.match(before.resultHash, /^[0-9a-f]{64}$/);
  assert.equal(before.resultState, 'available');
  journal.rebuildProjection();
  const after = journal.listAllInvocations().find((x) => x.invocationId === invId);
  assert.equal(after.resultHash, before.resultHash, 'Projection Rebuild 后 Result Hash 保持一致');
  assert.equal(after.resultRef, before.resultRef);

  const env = await harness(t, () => journal.listAllInvocations().filter((x) => String(x.invocationId).startsWith('inv-run-1-')));
  const ev = await env.finalize();
  const tInv = ev.snapshot.toolInvocations.find((x) => x.invocationId === invId);
  assert.equal(tInv.resultHash, before.resultHash);
  assert.equal(tInv.resultRef, before.resultRef);
  assert.equal('result' in tInv, false, 'Evidence 不得暴露原始结果正文');
  assert.equal(JSON.stringify(ev.snapshot).includes('raw-body'), false, 'Snapshot 不得包含原始结果正文');
});

test('TE5：result_json 损坏 → listAllInvocations 不抛异常、标记 corrupt，Review 拒绝', async (t) => {
  const dir = tmp(t);
  const journal = openToolJournal({ file: path.join(dir, 'journal.db') });
  t.after(() => { try { journal.close(); } catch {} });
  const invId = 'inv-run-1-corrupt';
  journal.appendEvents([
    { eventId: 'e1', invocationId: invId, eventType: 'InvocationReceived', occurredAt: new Date().toISOString(), payload: { toolId: 'knowledge.read', principalId: 'p1', action: 'tool.invoke.read', riskLevel: 'low' } },
    { eventId: 'e2', invocationId: invId, eventType: 'ExecutionSucceeded', occurredAt: new Date().toISOString(), payload: { result: { ok: true } } },
  ]);
  journal.__rawDatabaseForTests.exec(`UPDATE tool_journal_invocation SET result_json='{broken' WHERE invocation_id='${invId}'`);
  const all = journal.listAllInvocations();
  const bad = all.find((x) => x.invocationId === invId);
  assert.equal(bad.resultState, 'corrupt');
  assert.equal(bad.resultHash, null);
  assert.equal(bad.resultCorrupt, true);
  const env = await harness(t, () => all.filter((x) => String(x.invocationId).startsWith('inv-run-1-')));
  const ev = await env.finalize();
  assert.equal(ev.snapshot.toolEvidenceStatus, 'unavailable');
  assert.equal(ev.snapshot.toolEvidenceAvailable, false);
  assert.ok(ev.snapshot.problems.some((p) => p.startsWith('TOOL_RESULT_CORRUPT')));
  assert.throws(() => env.svc.submitForReview({ workId: env.work.workId, evidence: ev }), (e) => e.code === 'WORK_EVIDENCE_INVALID');
});

test('TE6：Tool Result 正文 / Permit / Authorization 事实变化改变 Evidence Hash', async (t) => {
  const dir = tmp(t);
  const journal = openToolJournal({ file: path.join(dir, 'journal.db') });
  t.after(() => { try { journal.close(); } catch {} });
  const invId = 'inv-run-1-hash';
  journal.appendEvents([
    { eventId: 'e1', invocationId: invId, eventType: 'InvocationReceived', occurredAt: new Date().toISOString(), payload: { toolId: 'knowledge.read', principalId: 'p1', action: 'tool.invoke.read', riskLevel: 'low' } },
    { eventId: 'e2', invocationId: invId, eventType: 'ExecutionSucceeded', occurredAt: new Date().toISOString(), payload: { result: { value: 'a' } } },
  ]);
  journal.__rawDatabaseForTests.exec(`UPDATE tool_journal_invocation SET permit_consumed=1 WHERE invocation_id='${invId}'`);
  const env = await harness(t, () => journal.listAllInvocations().filter((x) => String(x.invocationId).startsWith('inv-run-1-')));
  const ev1 = await env.finalize();
  journal.__rawDatabaseForTests.exec(`UPDATE tool_journal_invocation SET result_json='{"value":"b"}' WHERE invocation_id='${invId}'`);
  const ev2 = await env.finalize();
  assert.notEqual(ev2.evidenceHash, ev1.evidenceHash, 'Result 正文变化必须改变 Evidence Hash');
  journal.__rawDatabaseForTests.exec(`UPDATE tool_journal_invocation SET permit_id='permit-2' WHERE invocation_id='${invId}'`);
  const ev3 = await env.finalize();
  assert.notEqual(ev3.evidenceHash, ev2.evidenceHash, 'Permit ID 变化必须改变 Evidence Hash');
  journal.__rawDatabaseForTests.exec(`UPDATE tool_journal_invocation SET approval_id='approval-9' WHERE invocation_id='${invId}'`);
  const ev4 = await env.finalize();
  assert.notEqual(ev4.evidenceHash, ev3.evidenceHash, 'Authorization Decision Ref 变化必须改变 Evidence Hash');
  journal.__rawDatabaseForTests.exec(`UPDATE tool_journal_invocation SET permit_consumed=0 WHERE invocation_id='${invId}'`);
  const ev5 = await env.finalize();
  assert.notEqual(ev5.evidenceHash, ev4.evidenceHash, 'Permit Consumed 变化必须改变 Evidence Hash');
});

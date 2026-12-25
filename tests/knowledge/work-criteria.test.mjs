import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openWorkStore, WORK_STATUS } from '../../src/knowledge/work/work-store.mjs';
import { createWorkService } from '../../src/knowledge/work/work-service.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-criteria-'));
  const store = openWorkStore({ file: path.join(dir, 'work.db') });
  const runs = new Map();
  const service = createWorkService({
    store, getRunStatus: (id) => runs.get(id) ?? null, now: () => 1700000000000,
    getMembership: ({ principalId, committeeId }) => (principalId === 'reviewer' ? { membershipId: 'm-reviewer', principal_id: principalId, committee_id: committeeId, status: 'active' } : null),
    authorizeReview: () => ({ outcome: 'allow', reasonCodes: [], mandateIds: ['m-1'], decisionRef: 'test' }),
  });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, service, runs };
}

const criteria = [
  { criterionId: 'ac-artifact', description: '有产物', verificationKind: 'artifact_exists', required: true },
  { criterionId: 'ac-run', description: 'Run 终态', verificationKind: 'run_terminal', required: true },
  { criterionId: 'ac-review', description: '人工复核', verificationKind: 'manual_review', required: true },
];

function makeReady(service, workId = null) {
  const work = service.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', objective: 'o', createdBy: 'p:agent',
    allowedSourceIds: ['s1'], workId, acceptanceCriteria: criteria,
  });
  service.setContextManifest({
    workId: work.workId,
    sources: [{ sourceId: 's1', relativePath: 'a.md', contentHash: 'hash-1' }],
  });
  service.prepare({ workId: work.workId });
  return work;
}

test('WC1：Acceptance Criteria 持久化，prepare 后冻结', (t) => {
  const { service } = setup(t);
  const work = makeReady(service);
  const saved = service.getAcceptanceCriteria(work.workId);
  assert.equal(saved.length, 3);
  assert.equal(saved[0].status, 'pending');
  assert.throws(() => service.setAcceptanceCriteria({ workId: work.workId, criteria: [] }), /draft/);
});

test('WC2：Run 必须先绑定才能提交评审；证据满足后进入 review_required', (t) => {
  const { service, runs } = setup(t);
  const work = makeReady(service);
  assert.throws(() => service.submitForReview({ workId: work.workId }), /关联 Run|必须/);
  service.linkRun({ workId: work.workId, runId: 'run-1' });
  runs.set('run-1', { status: 'completed' });
  service.linkArtifact({ workId: work.workId, artifactId: 'art-1' });
  const evaluated = service.evaluateAcceptanceCriteria({ workId: work.workId });
  assert.equal(evaluated.find((c) => c.criterionId === 'ac-artifact').status, 'satisfied');
  assert.equal(evaluated.find((c) => c.criterionId === 'ac-run').status, 'satisfied');
  assert.equal(service.submitForReview({ workId: work.workId }).status, WORK_STATUS.REVIEW_REQUIRED);
});

test('WC3：缺少 Artifact 时 Criteria 阻止提交评审', (t) => {
  const { service, runs } = setup(t);
  const work = makeReady(service);
  service.linkRun({ workId: work.workId, runId: 'run-1' });
  runs.set('run-1', { status: 'completed' });
  assert.throws(() => service.submitForReview({ workId: work.workId }), /Acceptance Criteria/);
});

test('WC4：人工复核确认后 complete；未确认不能完成', (t) => {
  const { service, runs } = setup(t);
  const work = makeReady(service);
  service.linkRun({ workId: work.workId, runId: 'run-1' });
  runs.set('run-1', { status: 'completed' });
  service.linkArtifact({ workId: work.workId, artifactId: 'art-1' });
  service.submitForReview({ workId: work.workId });
  assert.throws(() => service.complete({ workId: work.workId }), /reviewId/);
  const review = service.submitReview({ workId: work.workId, actorContext: { principalId: 'reviewer' } });
  assert.equal(service.complete({ workId: work.workId, reviewId: review.reviewId }).status, WORK_STATUS.COMPLETED);
});

test('WC5：WorkLinkAdded 事件的 linkId 与 Store 关系记录一致', (t) => {
  const { store, service, runs } = setup(t);
  const work = makeReady(service);
  service.linkRun({ workId: work.workId, runId: 'run-1' });
  runs.set('run-1', { status: 'completed' });
  service.linkArtifact({ workId: work.workId, artifactId: 'art-1' });
  const links = service.getLinks(work.workId);
  const events = store.listEvents().filter((e) => e.eventType === 'WorkLinkAdded');
  assert.equal(events.length, 2);
  for (const e of events) {
    const link = links.find((l) => l.linkType === e.payload.linkType && l.refId === e.payload.refId);
    assert.ok(link, '关系记录必须存在');
    assert.equal(e.payload.linkId, link.linkId);
  }
  // 重复 link 不生成第二条事件
  service.linkRun({ workId: work.workId, runId: 'run-1' });
  assert.equal(store.listEvents().filter((e) => e.eventType === 'WorkLinkAdded').length, 2);
});

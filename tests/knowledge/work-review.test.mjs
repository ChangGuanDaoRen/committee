import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openWorkStore, WORK_STATUS } from '../../src/knowledge/work/work-store.mjs';
import { createWorkService } from '../../src/knowledge/work/work-service.mjs';

function setup(t, { allowReview = true, allowReviewCurrent = true, reviewerMembership = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-review-'));
  const store = openWorkStore({ file: path.join(dir, 'work.db') });
  const runs = new Map([['run-1', { runId: 'run-1', principalId: 'agent-1', status: 'completed' }]]);
  const service = createWorkService({
    store, getRunStatus: (id) => runs.get(id) ?? null,
    getMembership: ({ principalId, committeeId }) => (reviewerMembership && principalId === 'reviewer-1'
      ? { membershipId: 'm-review', principal_id: principalId, committee_id: committeeId, status: 'active' } : null),
    authorizeReview: () => (allowReview ? { outcome: 'allow', reasonCodes: [], mandateIds: ['m-review'], decisionRef: 'decision-1' } : { outcome: 'deny', reasonCodes: ['AUTH_NO_MANDATE'] }),
    authorizeReviewCurrent: () => (allowReviewCurrent ? { outcome: 'allow', reasonCodes: [], mandateIds: ['m-review-current'] } : { outcome: 'deny', reasonCodes: ['AUTH_MANDATE_NOT_FOUND'] }),
  });
  t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, service, runs };
}
function makeReviewReady(service) {
  const work = service.createWorkPackage({
    projectId: 'p1', committeeId: 'c1', title: 't', objective: 'o', createdBy: 'principal:agent-1', allowedSourceIds: ['s1'],
    acceptanceCriteria: [
      { criterionId: 'ac-artifact', description: 'artifact', verificationKind: 'artifact_exists', required: true },
      { criterionId: 'ac-run', description: 'run', verificationKind: 'run_terminal', required: true },
      { criterionId: 'ac-review', description: 'review', verificationKind: 'manual_review', required: true },
    ],
  });
  service.setContextManifest({ workId: work.workId, sources: [{ sourceId: 's1', relativePath: 'a.md', contentHash: 'h1' }] });
  service.prepare({ workId: work.workId });
  service.linkRun({ workId: work.workId, runId: 'run-1' });
  service.linkArtifact({ workId: work.workId, artifactId: 'art-1' });
  service.submitForReview({ workId: work.workId });
  return work;
}

test('RV1：Agent 不能复核自己；无 Membership/无授权不能复核', (t) => {
  const { service } = setup(t);
  const work = makeReviewReady(service);
  assert.throws(() => service.submitReview({ workId: work.workId, actorContext: { principalId: 'agent-1' } }), /执行 Agent 不能复核/);
  assert.throws(() => service.submitReview({ workId: work.workId, actorContext: { principalId: 'stranger' } }), /有效 Membership/);
  const noAuth = setup(t, { allowReview: false });
  const w2 = makeReviewReady(noAuth.service);
  assert.throws(() => noAuth.service.submitReview({ workId: w2.workId, actorContext: { principalId: 'reviewer-1' } }), /复核授权被拒绝/);
});

test('RV2：伪造 reviewId / 未批准 review 不能完成', (t) => {
  const { service } = setup(t);
  const work = makeReviewReady(service);
  assert.throws(() => service.complete({ workId: work.workId, reviewId: 'wrev-fake' }), /复核记录不存在/);
  const rejected = service.submitReview({ workId: work.workId, actorContext: { principalId: 'reviewer-1' }, decision: 'rejected', comment: '证据不足' });
  assert.equal(rejected.decision, 'rejected');
  assert.equal(service.getWorkPackage(work.workId).status, WORK_STATUS.REVIEW_REQUIRED);
  assert.throws(() => service.complete({ workId: work.workId, reviewId: rejected.reviewId }), /复核未通过/);
});

test('RV3：只有真实独立 Review Record 才能完成', (t) => {
  const { service } = setup(t);
  const work = makeReviewReady(service);
  const review = service.submitReview({ workId: work.workId, actorContext: { principalId: 'reviewer-1' }, decision: 'approved' });
  const done = service.complete({ workId: work.workId, reviewId: review.reviewId, actorRef: 'principal:reviewer-1' });
  assert.equal(done.status, WORK_STATUS.COMPLETED);
  assert.equal(service.listReviews(work.workId).length, 1);
});

test('RV4：Evidence 变化后旧 Review 失效（不能批准新成果）', (t) => {
  const { service } = setup(t);
  const work = makeReviewReady(service);
  const review = service.submitReview({ workId: work.workId, actorContext: { principalId: 'reviewer-1' }, decision: 'approved' });
  service.linkArtifact({ workId: work.workId, artifactId: 'art-2' });
  assert.throws(() => service.complete({ workId: work.workId, reviewId: review.reviewId }), /Evidence 已变化/);
});

test('RV5：Criteria 变化后旧 Review 失效', (t) => {
  const { store, service } = setup(t);
  const work = makeReviewReady(service);
  const review = service.submitReview({ workId: work.workId, actorContext: { principalId: 'reviewer-1' }, decision: 'approved' });
  store.setAcceptanceCriteria(work.workId, [{ criterionId: 'ac-new', description: 'new', verificationKind: 'artifact_exists', required: true, status: 'satisfied', evidenceRefs: ['art-1'] }], new Date().toISOString());
  assert.throws(() => service.complete({ workId: work.workId, reviewId: review.reviewId }), /Criteria 已变化/);
});

test('RV6：reviewConfirmed 布尔审批被拒绝', (t) => {
  const { service } = setup(t);
  const work = makeReviewReady(service);
  assert.throws(() => service.complete({ workId: work.workId, reviewConfirmed: true }), /不再接受 reviewConfirmed/);
});


test('RV7：复核后复核人当前授权失效，旧 Review 不能完成 WorkPackage', (t) => {
  const { service } = setup(t, { allowReviewCurrent: false });
  const work = makeReviewReady(service);
  const review = service.submitReview({ workId: work.workId, actorContext: { principalId: 'reviewer-1' }, decision: 'approved' });
  assert.throws(() => service.complete({ workId: work.workId, reviewId: review.reviewId }),
    (e) => e.code === 'WORK_REVIEW_UNAUTHORIZED');
});

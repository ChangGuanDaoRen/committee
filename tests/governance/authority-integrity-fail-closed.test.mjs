// POC-13.2：hasActiveReviewMandate 日期/动作 fail-closed 与 complete() 判定一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasActiveReviewMandate } from '../../src/governance/organization-integrity.mjs';
import { evaluateOrganizationPolicy } from '../../src/authorization/policy-evaluator.mjs';

const NOW = Date.parse('2026-12-27T00:00:00.000Z');
const VALID_FROM = '2026-12-26T00:00:00.000Z';
const EXPIRES_AT = '2026-12-28T00:00:00.000Z';
const REVIEW = { reviewerPrincipalId: 'reviewer-1', committeeId: 'c1', decision: 'approved' };

function snapshotOf(mandateOverrides = {}) {
  return {
    revision: 1,
    principals: [{ principal_id: 'reviewer-1', kind: 'service', display_name: 'Reviewer', created_at: VALID_FROM }],
    committees: [{ committee_id: 'c1', name: '委员会', status: 'active', created_at: VALID_FROM }],
    memberships: [{ membership_id: 'm1', principal_id: 'reviewer-1', committee_id: 'c1', status: 'active', granted_at: VALID_FROM }],
    roleDefinitions: [], roleAssignments: [], meetings: [], attendances: [], proposals: [], votes: [], ballots: [],
    decisions: [], minutes: [], agendas: [], agendaItems: [], resolutions: [],
    mandates: [{
      mandate_id: 'mandate-review', issuer_principal_id: 'root', grantee_principal_id: 'reviewer-1',
      committee_id: 'c1', membership_id: 'm1', basis_role_assignment_id: null,
      actions_json: JSON.stringify(['knowledge.work.review']), tool_ids_json: '[]',
      resource_scope_json: JSON.stringify({ resourceTypes: [], resourceIds: [], dataDomains: [] }),
      constraints_json: JSON.stringify({ maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false }),
      valid_from: VALID_FROM, expires_at: EXPIRES_AT, delegable: 0, max_delegation_depth: 0,
      parent_mandate_id: null, delegation_id: null, policy_version: 'poc-03-org-policy-v1@poc-13-action-catalog-v4',
      status: 'active', issued_at: VALID_FROM, revoked_at: null, request_fingerprint: 'fp',
      ...mandateOverrides,
    }],
    delegations: [],
  };
}

const CASES = [
  ['非法 valid_from', { valid_from: 'not-a-date' }],
  ['非法 expires_at', { expires_at: 'not-a-date' }],
  ['缺失日期', { valid_from: null, expires_at: null }],
  ['已过期', { expires_at: '2026-12-26T12:00:00.000Z' }],
  ['尚未生效', { valid_from: '2026-12-28T00:00:00.000Z' }],
  ['actions_json 非法', { actions_json: '{invalid' }],
  ['actions_json 非数组', { actions_json: JSON.stringify({ action: 'knowledge.work.review' }) }],
  ['缺少 review 动作', { actions_json: JSON.stringify(['knowledge.work.read']) }],
];

for (const [name, overrides] of CASES) {
  test(`HMR：${name} → 审计与 complete() 均拒绝`, () => {
    const snapshot = snapshotOf(overrides);
    assert.equal(hasActiveReviewMandate(snapshot, REVIEW, NOW), false);
    const decision = evaluateOrganizationPolicy(snapshot, {
      actorContext: { principalId: 'reviewer-1' }, action: 'knowledge.work.review',
      resource: { type: 'work_package', id: 'w1', dataDomains: [] },
    }, { now: NOW });
    assert.equal(decision.outcome, 'deny');
  });
}

test('HMR：合法 Mandate → 审计与 complete() 均允许', () => {
  const snapshot = snapshotOf();
  assert.equal(hasActiveReviewMandate(snapshot, REVIEW, NOW), true);
  const decision = evaluateOrganizationPolicy(snapshot, {
    actorContext: { principalId: 'reviewer-1' }, action: 'knowledge.work.review',
    resource: { type: 'work_package', id: 'w1', dataDomains: [] },
  }, { now: NOW });
  assert.equal(decision.outcome, 'allow');
});

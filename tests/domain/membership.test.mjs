// Membership 领域测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, reg, mkCommittee, join } from './helpers.mjs';

test('M1：正常加入', (t) => {
  const { org } = makeOrg(t, 'committee-m1-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);

  const membership = org.getMembership(m);
  assert.equal(membership.principal_id, 'p-1');
  assert.equal(membership.committee_id, c);
  assert.equal(membership.status, 'active');
  assert.equal(membership.revoked_at, null);
});

test('M2：不存在 Principal 被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-m2-');
  const c = mkCommittee(org, '委员会');
  assert.throws(() => join(org, 'no-such', c), (e) => e.code === 'ORG_PRINCIPAL_NOT_FOUND');
});

test('M3：不存在 Committee 被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-m3-');
  reg(org, 'p-1');
  assert.throws(() => join(org, 'p-1', 'no-such'), (e) => e.code === 'ORG_COMMITTEE_NOT_FOUND');
});

test('M4：archived Committee 被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-m4-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  org.archiveCommittee({ committeeId: c, actorRef: 'test' });
  assert.throws(() => join(org, 'p-1', c), (e) => e.code === 'ORG_COMMITTEE_ARCHIVED');
});

test('M5：重复加入被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-m5-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  join(org, 'p-1', c);
  assert.throws(() => join(org, 'p-1', c), (e) => e.code === 'ORG_MEMBERSHIP_ALREADY_ACTIVE');
});

test('M6：正常撤销', (t) => {
  const { org } = makeOrg(t, 'committee-m6-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  org.revokeMembership({ membershipId: m, reason: 'test', actorRef: 'test' });

  const membership = org.getMembership(m);
  assert.equal(membership.status, 'revoked');
  assert.ok(membership.revoked_at);
});

test('M7：重复撤销被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-m7-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  org.revokeMembership({ membershipId: m, actorRef: 'test' });
  assert.throws(() => org.revokeMembership({ membershipId: m, actorRef: 'test' }),
    (e) => e.code === 'ORG_MEMBERSHIP_REVOKED');
});

test('M8：撤销不存在的成员关系被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-m8-');
  assert.throws(() => org.revokeMembership({ membershipId: 'no-such', actorRef: 'test' }),
    (e) => e.code === 'ORG_MEMBERSHIP_NOT_FOUND');
});

test('M9：撤销后历史保留，重新加入产生新 ID', (t) => {
  const { org } = makeOrg(t, 'committee-m9-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m1 = join(org, 'p-1', c);
  org.revokeMembership({ membershipId: m1, actorRef: 'test' });
  const m2 = join(org, 'p-1', c);

  assert.notEqual(m1, m2, '重新加入必须产生新的 membershipId');
  const history = org.listMembershipHistory('p-1', c);
  assert.equal(history.length, 2);
  assert.equal(history[0].membership_id, m1);
  assert.equal(history[0].status, 'revoked');
  assert.equal(history[1].membership_id, m2);
  assert.equal(history[1].status, 'active');
});

test('M10：成员列表只含 active 成员，并带职务', (t) => {
  const { org } = makeOrg(t, 'committee-m10-');
  reg(org, 'p-1', 'agent', '主体一');
  reg(org, 'p-2', 'agent', '主体二');
  const c = mkCommittee(org, '委员会');
  const m1 = join(org, 'p-1', c);
  join(org, 'p-2', c);
  const role = org.defineRole({ committeeId: c, name: '委员', scope: 'member', actorRef: 'test' }).payload.roleDefinitionId;
  org.assignRole({ membershipId: m1, roleDefinitionId: role, assignedBy: 'p-1', actorRef: 'test' });

  const members = org.listCommitteeMembers(c);
  assert.equal(members.length, 2);
  const one = members.find((m) => m.principalId === 'p-1');
  assert.equal(one.roles.length, 1);
  assert.equal(one.roles[0].name, '委员');

  org.revokeMembership({ membershipId: m1, actorRef: 'test' });
  assert.equal(org.listCommitteeMembers(c).length, 1);
});

test('M11：Projection 重建后成员历史正确', (t) => {
  const { org, store } = makeOrg(t, 'committee-m11-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m1 = join(org, 'p-1', c);
  org.revokeMembership({ membershipId: m1, actorRef: 'test' });
  const m2 = join(org, 'p-1', c);

  const before = org.listMembershipHistory('p-1', c);
  store.rebuildProjection();
  const after = org.listMembershipHistory('p-1', c);

  assert.deepEqual(after, before);
  assert.equal(after.length, 2);
  assert.equal(after.filter((m) => m.status === 'active')[0].membership_id, m2);
});

test('M12：Membership 不包含职务字段', (t) => {
  const { org } = makeOrg(t, 'committee-m12-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const membership = org.getMembership(m);
  assert.equal(Object.hasOwn(membership, 'role'), false, 'membership 不得有 role 字段');
});

test('M13：同一 Principal 在不同委员会可同时 active', (t) => {
  const { org } = makeOrg(t, 'committee-m13-');
  reg(org, 'p-1');
  const c1 = mkCommittee(org, '委员会一');
  const c2 = mkCommittee(org, '委员会二', c1);
  join(org, 'p-1', c1);
  join(org, 'p-1', c2);
  const active = org.listPrincipalMemberships('p-1').filter((m) => m.status === 'active');
  assert.equal(active.length, 2);
});

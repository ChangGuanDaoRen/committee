// RoleDefinition / RoleAssignment 领域测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, reg, mkCommittee, join, defineRole, assign } from './helpers.mjs';

test('R1：正常定义职务', (t) => {
  const { org } = makeOrg(t, 'committee-r1-');
  const c = mkCommittee(org, '委员会');
  const id = defineRole(org, c, '委员', 'member');
  const defs = org.listRoleDefinitions(c);
  assert.equal(defs.length, 1);
  assert.equal(defs[0].name, '委员');
  assert.equal(defs[0].scope, 'member');
});

test('R2：同一委员会同名职务被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r2-');
  const c = mkCommittee(org, '委员会');
  defineRole(org, c, '委员');
  assert.throws(() => defineRole(org, c, '委员'), (e) => e.code === 'ORG_ROLE_NAME_DUPLICATE');
});

test('R3：不同委员会可同名职务', (t) => {
  const { org } = makeOrg(t, 'committee-r3-');
  const c1 = mkCommittee(org, '委员会一');
  const c2 = mkCommittee(org, '委员会二', c1);
  defineRole(org, c1, '委员');
  defineRole(org, c2, '委员');
  assert.equal(org.listRoleDefinitions(c1).length, 1);
  assert.equal(org.listRoleDefinitions(c2).length, 1);
});

test('R4：不存在 Committee 被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r4-');
  assert.throws(() => defineRole(org, 'no-such', '委员'), (e) => e.code === 'ORG_COMMITTEE_NOT_FOUND');
});

test('R5：archived Committee 定义职务被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r5-');
  const c = mkCommittee(org, '委员会');
  org.archiveCommittee({ committeeId: c, actorRef: 'test' });
  assert.throws(() => defineRole(org, c, '委员'), (e) => e.code === 'ORG_COMMITTEE_ARCHIVED');
});

test('R6：非法 scope 被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r6-');
  const c = mkCommittee(org, '委员会');
  for (const bad of ['admin', 'owner', '', null]) {
    assert.throws(
      () => org.defineRole({ committeeId: c, name: 'X', scope: bad, actorRef: 'test' }),
      (e) => e.code === 'ORG_ROLE_INVALID_SCOPE' || e.code === 'ORG_INVALID_INPUT',
      `scope=${String(bad)} 应被拒绝`,
    );
  }
});

test('R7：正常任命', (t) => {
  const { org } = makeOrg(t, 'committee-r7-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  const a = assign(org, m, r, 'p-root');

  const assignments = org.listRoleAssignments(m);
  assert.equal(assignments.length, 1);
  assert.equal(assignments[0].role_assignment_id, a);
  assert.equal(assignments[0].assigned_by, 'p-root');
  assert.equal(assignments[0].status, 'active');
});

test('R8：非成员任命被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r8-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const r = defineRole(org, c, '委员');
  assert.throws(
    () => org.assignRole({ membershipId: 'no-such', roleDefinitionId: r, assignedBy: 'x', actorRef: 'test' }),
    (e) => e.code === 'ORG_ROLE_ASSIGNMENT_REQUIRES_MEMBERSHIP',
  );
});

test('R9：已撤销 Membership 任命被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r9-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  org.revokeMembership({ membershipId: m, actorRef: 'test' });

  assert.throws(
    () => org.assignRole({ membershipId: m, roleDefinitionId: r, assignedBy: 'x', actorRef: 'test' }),
    (e) => e.code === 'ORG_ROLE_ASSIGNMENT_REQUIRES_MEMBERSHIP',
  );
});

test('R10：跨委员会职务任命被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r10-');
  reg(org, 'p-1');
  const c1 = mkCommittee(org, '委员会一');
  const c2 = mkCommittee(org, '委员会二', c1);
  const m1 = join(org, 'p-1', c1);
  const r2 = defineRole(org, c2, '委员');

  assert.throws(
    () => org.assignRole({ membershipId: m1, roleDefinitionId: r2, assignedBy: 'x', actorRef: 'test' }),
    (e) => e.code === 'ORG_ROLE_COMMITTEE_MISMATCH',
  );
});

test('R11：同一成员可担任多个不同职务', (t) => {
  const { org } = makeOrg(t, 'committee-r11-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r1 = defineRole(org, c, '委员', 'member');
  const r2 = defineRole(org, c, '秘书', 'leadership');

  assign(org, m, r1);
  assign(org, m, r2);
  assert.equal(org.listRoleAssignments(m).filter((a) => a.status === 'active').length, 2);
});

test('R12：同一职务重复任命被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r12-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  assign(org, m, r);
  assert.throws(() => assign(org, m, r), (e) => e.code === 'ORG_ROLE_ASSIGNMENT_ALREADY_ACTIVE');
});

test('R13：正常撤销任命，不影响其他职务', (t) => {
  const { org } = makeOrg(t, 'committee-r13-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r1 = defineRole(org, c, '委员', 'member');
  const r2 = defineRole(org, c, '秘书', 'leadership');
  const a1 = assign(org, m, r1);
  const a2 = assign(org, m, r2);

  org.revokeRoleAssignment({ roleAssignmentId: a1, actorRef: 'test' });

  const active = org.listRoleAssignments(m).filter((a) => a.status === 'active');
  assert.equal(active.length, 1);
  assert.equal(active[0].role_assignment_id, a2);
});

test('R14：撤销不存在的任命被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-r14-');
  assert.throws(() => org.revokeRoleAssignment({ roleAssignmentId: 'no-such', actorRef: 'test' }),
    (e) => e.code === 'ORG_ROLE_ASSIGNMENT_NOT_FOUND');
});

test('R15：历史任命保留，重新任命产生新 ID', (t) => {
  const { org } = makeOrg(t, 'committee-r15-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  const a1 = assign(org, m, r);
  org.revokeRoleAssignment({ roleAssignmentId: a1, actorRef: 'test' });
  const a2 = assign(org, m, r);

  assert.notEqual(a1, a2);
  const all = org.listRoleAssignments(m);
  assert.equal(all.length, 2);
  assert.equal(all.find((a) => a.role_assignment_id === a1).status, 'revoked');
  assert.equal(all.find((a) => a.role_assignment_id === a2).status, 'active');
});

test('R16：同一 Principal 在不同委员会担任不同职务', (t) => {
  const { org } = makeOrg(t, 'committee-r16-');
  reg(org, 'p-1');
  const c1 = mkCommittee(org, '委员会一');
  const c2 = mkCommittee(org, '委员会二', c1);
  const m1 = join(org, 'p-1', c1);
  const m2 = join(org, 'p-1', c2);
  const r1 = defineRole(org, c1, '主席', 'leadership');
  const r2 = defineRole(org, c2, '委员', 'member');
  assign(org, m1, r1);
  assign(org, m2, r2);

  const roles = org.listPrincipalRoles('p-1').filter((r) => r.status === 'active');
  assert.equal(roles.length, 2);
  assert.deepEqual(roles.map((r) => r.roleName).sort(), ['主席', '委员']);
  assert.deepEqual(roles.map((r) => r.committeeId).sort(), [c1, c2].sort());
});

test('R17：职务定义不产生任何权限字段', (t) => {
  const { org } = makeOrg(t, 'committee-r17-');
  const c = mkCommittee(org, '委员会');
  defineRole(org, c, '主席', 'leadership');
  const def = org.listRoleDefinitions(c)[0];
  // scope 只是分类标签，不能带出权限集合
  assert.equal(Object.hasOwn(def, 'permissions'), false);
  assert.equal(Object.hasOwn(def, 'grants'), false);
  assert.deepEqual(Object.keys(def).sort(), ['committee_id', 'defined_at', 'name', 'role_definition_id', 'scope', 'semantic_key']);
});

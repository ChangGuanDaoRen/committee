// Projection 重建与一致性测试（POC-02）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeOrg, reg, mkCommittee, join, defineRole, assign, makeTempDir, makeTempDirFor, removeDir,
} from './helpers.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';

/** 造一个覆盖五类实体的组织。 */
function buildFullOrg(org) {
  reg(org, 'p-root', 'user-root', '根（合成）');
  reg(org, 'p-a1', 'agent', 'Agent 一');
  reg(org, 'p-a2', 'agent', 'Agent 二');
  reg(org, 'p-s1', 'service', '服务一');

  const root = mkCommittee(org, '合成中央委员会');
  const l1 = mkCommittee(org, '一级委员会', root);
  const l2 = mkCommittee(org, '二级委员会', l1);

  const m1 = join(org, 'p-a1', root);
  const m2 = join(org, 'p-a2', l1);
  const m3 = join(org, 'p-a1', l2);

  const rChair = defineRole(org, root, '主席', 'leadership');
  const rMember = defineRole(org, root, '委员', 'member');
  const rSec = defineRole(org, l1, '秘书', 'leadership');
  const rL2Member = defineRole(org, l2, '委员', 'member');

  // 职务必须与成员关系属于同一委员会
  assign(org, m1, rChair, 'p-root');
  assign(org, m1, rMember, 'p-root');
  assign(org, m2, rSec, 'p-root');
  assign(org, m3, rL2Member, 'p-root');

  return { root, l1, l2, m1, m2, m3, rChair, rMember, rSec, rL2Member };
}

test('PR1：从零重建五类实体', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr1-');
  buildFullOrg(org);

  const before = store.readProjection();
  assert.equal(before.principals.length, 4);
  assert.equal(before.committees.length, 3);
  assert.equal(before.memberships.length, 3);
  assert.equal(before.roleDefinitions.length, 4);
  assert.equal(before.roleAssignments.length, 4);

  store.rebuildProjection();
  const after = store.readProjection();
  assert.deepEqual(after, before);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('PR2：重建两次结果相同', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr2-');
  buildFullOrg(org);

  store.rebuildProjection();
  const first = store.readProjection();
  store.rebuildProjection();
  const second = store.readProjection();
  assert.deepEqual(second, first);
});

test('PR3：多级组织关系重建后一致', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr3-');
  const { root, l1, l2 } = buildFullOrg(org);

  const treeBefore = org.getCommitteeTree(root);
  const ancestorsBefore = org.getCommitteeAncestors(l2);
  store.rebuildProjection();
  const treeAfter = org.getCommitteeTree(root);
  const ancestorsAfter = org.getCommitteeAncestors(l2);

  assert.deepEqual(treeAfter, treeBefore);
  assert.deepEqual(ancestorsAfter, ancestorsBefore);
  assert.deepEqual(ancestorsAfter, [l1, root]);
});

test('PR4：成员历史重建后一致', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr4-');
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

test('PR5：职务历史重建后一致', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr5-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  const a1 = assign(org, m, r);
  org.revokeRoleAssignment({ roleAssignmentId: a1, actorRef: 'test' });
  const a2 = assign(org, m, r);

  const before = org.listRoleAssignments(m);
  store.rebuildProjection();
  const after = org.listRoleAssignments(m);

  assert.deepEqual(after, before);
  assert.equal(after.length, 2);
  assert.equal(after.find((a) => a.role_assignment_id === a1).status, 'revoked');
  assert.equal(after.find((a) => a.role_assignment_id === a2).status, 'active');
});

test('PR6：级联撤销结果重建后一致', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr6-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r1 = defineRole(org, c, '委员', 'member');
  const r2 = defineRole(org, c, '秘书', 'leadership');
  assign(org, m, r1);
  assign(org, m, r2);
  org.revokeMembership({ membershipId: m, actorRef: 'test' });

  const before = {
    memberships: org.listMembershipHistory('p-1', c),
    assignments: org.listRoleAssignments(m),
    invariants: org.checkInvariants(),
  };
  store.rebuildProjection();
  const after = {
    memberships: org.listMembershipHistory('p-1', c),
    assignments: org.listRoleAssignments(m),
    invariants: org.checkInvariants(),
  };
  assert.deepEqual(after, before);
  assert.equal(after.invariants.ok, true);
});

test('PR7：投影被清空后重建可恢复', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr7-', { rawAccess: true });
  buildFullOrg(org);
  const before = store.readProjection();

  // 清空所有投影表
  const raw = store.__rawDatabaseForTests;
  raw.exec('DELETE FROM org_projection_role_assignment');
  raw.exec('DELETE FROM org_projection_role_definition');
  raw.exec('DELETE FROM org_projection_membership');
  raw.exec('DELETE FROM org_projection_committee');
  raw.exec('DELETE FROM org_projection_principal');
  raw.exec('DELETE FROM org_projection_state');
  assert.equal(store.readProjection().principals.length, 0);

  store.rebuildProjection();
  assert.deepEqual(store.readProjection(), before);
});

test('PR8：投影被改坏后一致性自检能发现', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr8-', { rawAccess: true });
  buildFullOrg(org);
  assert.equal(store.verifyProjectionConsistency().ok, true);

  store.__rawDatabaseForTests.run(
    "UPDATE org_projection_principal SET display_name = '被改坏' WHERE principal_id = 'p-a1'",
  );
  const check = store.verifyProjectionConsistency();
  assert.equal(check.ok, false);
  assert.equal(check.actual.principals.find((p) => p.principal_id === 'p-a1').display_name, '被改坏');
});

test('PR9：备份恢复后五类实体一致', async (t) => {
  const dir = makeTempDirFor(t, 'committee-pr9-');
  const file = path.join(dir, 'org.db');

  const instance = openCommittee({  file , mode: MODES.TEST_ONLY });
  buildFullOrg(instance.__internal.org);
  const before = instance.__internal.store.readProjection();
  const backupFile = path.join(dir, 'backup', 'b.db');
  await instance.__internal.store.backupTo(backupFile);
  instance.close();

  const restored = openCommittee({  file: backupFile , mode: MODES.TEST_ONLY });
  t.after(() => restored.close());

  assert.deepEqual(restored.__internal.store.readProjection(), before);
  assert.equal(restored.__internal.store.verifyProjectionConsistency().ok, true);
  assert.equal(restored.__internal.org.checkInvariants().ok, true);
});

test('PR10：重建时执行防御性不变量检查', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr10-', { rawAccess: true });
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  assign(org, m, r);

  // 绕过领域层直接把成员标为 revoked，制造「active 职务 + revoked 成员」
  const raw = store.__rawDatabaseForTests;
  raw.run("UPDATE org_projection_membership SET status='revoked' WHERE membership_id = ?", m);

  const check = org.checkInvariants();
  assert.equal(check.ok, false);
  assert.ok(
    check.problems.some((p) => p.code === 'ORG_REPLAY_INVARIANT_VIOLATION'),
    `应报告级联不变量违反，实际：${JSON.stringify(check.problems)}`,
  );

  // 重建会按事件重放，恢复正确状态
  store.rebuildProjection();
  assert.equal(org.checkInvariants().ok, true);
});

test('PR11：空库重建不报错', (t) => {
  const { store } = makeOrg(t, 'committee-pr11-');
  const result = store.rebuildProjection();
  assert.equal(result.applied, 0);
  assert.deepEqual(store.readProjection(), {
    principals: [], committees: [], memberships: [], roleDefinitions: [], roleAssignments: [],
    mandates: [], delegations: [],
    // POC-05 治理投影
    meetings: [], attendances: [], proposals: [], votes: [], ballots: [], decisions: [], minutes: [],
    // POC-13
    agendas: [], agendaItems: [], resolutions: [],
  });
});

test('PR12：重建后完整性检查通过', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr12-');
  buildFullOrg(org);
  store.rebuildProjection();
  const integrity = store.checkIntegrity();
  assert.equal(integrity.ok, true);
  assert.deepEqual(integrity.foreignKeys, []);
});

test('PR13：Projection 不是事实源（事件才是）', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr13-', { rawAccess: true });
  buildFullOrg(org);

  // 直接篡改投影，事件不变
  store.__rawDatabaseForTests.run("UPDATE org_projection_committee SET name='篡改名' WHERE parent_id IS NULL");
  const tampered = org.listCommittees().find((c) => c.parent_id === null);
  assert.equal(tampered.name, '篡改名');

  // 重建后回到事件事实
  store.rebuildProjection();
  const restored = org.listCommittees().find((c) => c.parent_id === null);
  assert.equal(restored.name, '合成中央委员会');
});

test('PR14：事件数不被重建改变', (t) => {
  const { org, store } = makeOrg(t, 'committee-pr14-');
  buildFullOrg(org);
  const before = store.readAllEvents().length;
  store.rebuildProjection();
  store.rebuildProjection();
  assert.equal(store.readAllEvents().length, before, '重建不得增删事件');
  assert.equal(fs.existsSync(store.file), true);
});

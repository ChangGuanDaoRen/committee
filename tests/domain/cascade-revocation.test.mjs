// 级联撤销测试（POC-02 最重要的制度选择）。
//
// 核心不变量：active RoleAssignment => active Membership
// 撤销成员必须同时撤销其所有 active 职务，且在同一事务内原子完成。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeOrg, reg, mkCommittee, join, defineRole, assign,
} from './helpers.mjs';

test('X1：一个成员一个职务，撤销成员时两者均撤销', (t) => {
  const { org, store } = makeOrg(t, 'committee-x1-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  const a = assign(org, m, r);

  const result = org.revokeMembership({ membershipId: m, actorRef: 'test' });

  assert.deepEqual(result.revokedRoleAssignments, [a]);
  assert.equal(org.getMembership(m).status, 'revoked');
  assert.equal(org.listRoleAssignments(m)[0].status, 'revoked');
  assert.equal(org.checkInvariants().ok, true);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('X2：一个成员多个职务，撤销时全部撤销', (t) => {
  const { org } = makeOrg(t, 'committee-x2-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r1 = defineRole(org, c, '委员', 'member');
  const r2 = defineRole(org, c, '秘书', 'leadership');
  const r3 = defineRole(org, c, '审计员', 'member');
  const a1 = assign(org, m, r1);
  const a2 = assign(org, m, r2);
  const a3 = assign(org, m, r3);

  const result = org.revokeMembership({ membershipId: m, actorRef: 'test' });

  assert.equal(result.revokedRoleAssignments.length, 3);
  assert.deepEqual([...result.revokedRoleAssignments].sort(), [a1, a2, a3].sort());
  const assignments = org.listRoleAssignments(m);
  assert.equal(assignments.filter((a) => a.status === 'active').length, 0);
  assert.equal(org.checkInvariants().ok, true);
});

test('X3：多委员会成员，撤销其中一个不影响其他委员会', (t) => {
  const { org } = makeOrg(t, 'committee-x3-');
  reg(org, 'p-1');
  const c1 = mkCommittee(org, '委员会一');
  const c2 = mkCommittee(org, '委员会二', c1);
  const m1 = join(org, 'p-1', c1);
  const m2 = join(org, 'p-1', c2);
  const r1 = defineRole(org, c1, '委员');
  const r2 = defineRole(org, c2, '委员');
  const a1 = assign(org, m1, r1);
  const a2 = assign(org, m2, r2);

  org.revokeMembership({ membershipId: m1, actorRef: 'test' });

  assert.equal(org.getMembership(m1).status, 'revoked');
  assert.equal(org.getMembership(m2).status, 'active', '其他委员会成员资格不受影响');
  assert.equal(org.listRoleAssignments(m1)[0].status, 'revoked');
  assert.equal(org.listRoleAssignments(m2)[0].status, 'active', '其他委员会职务不受影响');
  assert.equal(a1 !== a2, true);
});

test('X4：撤销后重新加入，不恢复旧职务', (t) => {
  const { org } = makeOrg(t, 'committee-x4-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m1 = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  const a1 = assign(org, m1, r);
  org.revokeMembership({ membershipId: m1, actorRef: 'test' });

  const m2 = join(org, 'p-1', c);
  assert.notEqual(m1, m2);
  assert.equal(org.listRoleAssignments(m2).length, 0, '新成员关系不带任何职务');

  const oldAssignment = org.listRoleAssignments(m1)[0];
  assert.equal(oldAssignment.role_assignment_id, a1);
  assert.equal(oldAssignment.status, 'revoked');
});

test('X5：级联撤销中途失败，整批回滚', (t) => {
  const { org, store } = makeOrg(t, 'committee-x5-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r1 = defineRole(org, c, '委员');
  const r2 = defineRole(org, c, '秘书', 'leadership');
  assign(org, m, r1);
  assign(org, m, r2);

  const eventsBefore = store.readAllEvents().length;
  const revisionBefore = store.currentRevision();

  // 制造失败：第二条事件带非法 payload（不存在的 roleAssignmentId 不会失败，
  // 因此用一个必然被结构校验拒绝的字段）
  assert.throws(() => {
    store.appendEvents([
      { eventType: 'RoleAssignmentRevoked', payload: { roleAssignmentId: 'x1' }, actorRef: 'test' },
      { eventType: 'MembershipRevoked', payload: {}, actorRef: 'test' },
    ]);
  }, (e) => e.code === 'ORG_INVALID_INPUT');

  assert.equal(store.readAllEvents().length, eventsBefore, '失败后事件数不变');
  assert.equal(store.currentRevision(), revisionBefore, '失败后版本不变');
  assert.equal(org.getMembership(m).status, 'active', '成员关系仍为 active');
  assert.equal(org.listRoleAssignments(m).filter((a) => a.status === 'active').length, 2);
});

test('X6：重复请求幂等，不产生重复事件', (t) => {
  const { org, store } = makeOrg(t, 'committee-x6-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  assign(org, m, r);

  const first = org.revokeMembership({ membershipId: m, actorRef: 'test' });
  const countAfterFirst = store.readAllEvents().length;

  // 再撤一次：领域层会因 status 已是 revoked 而拒绝（不是静默幂等）
  assert.throws(() => org.revokeMembership({ membershipId: m, actorRef: 'test' }),
    (e) => e.code === 'ORG_MEMBERSHIP_REVOKED');
  assert.equal(store.readAllEvents().length, countAfterFirst, '被拒绝后事件数不变');
  assert.equal(first.revokedRoleAssignments.length, 1);
});

test('X7：级联撤销的事件顺序是先职务后成员', (t) => {
  const { org, store } = makeOrg(t, 'committee-x7-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  assign(org, m, r);

  const before = store.readAllEvents().length;
  org.revokeMembership({ membershipId: m, actorRef: 'test' });
  const added = store.readAllEvents().slice(before);

  assert.equal(added.length, 2);
  assert.equal(added[0].eventType, 'RoleAssignmentRevoked', '先撤职务');
  assert.equal(added[1].eventType, 'MembershipRevoked', '再撤成员');
});

test('X8：归档委员会时级联撤销其所有成员与职务', (t) => {
  const { org, store } = makeOrg(t, 'committee-x8-');
  reg(org, 'p-1');
  reg(org, 'p-2');
  const c = mkCommittee(org, '委员会');
  const m1 = join(org, 'p-1', c);
  const m2 = join(org, 'p-2', c);
  const r = defineRole(org, c, '委员');
  const a1 = assign(org, m1, r);
  const a2 = assign(org, m2, r);

  const result = org.archiveCommittee({ committeeId: c, actorRef: 'test' });

  assert.deepEqual([...result.revokedMemberships].sort(), [m1, m2].sort());
  assert.deepEqual([...result.revokedRoleAssignments].sort(), [a1, a2].sort());
  assert.equal(org.getCommittee(c).status, 'archived');
  assert.equal(org.listCommitteeMembers(c).length, 0);
  assert.equal(org.checkInvariants().ok, true);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('X9：归档后重建投影，级联结果一致', (t) => {
  const { org, store } = makeOrg(t, 'committee-x9-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  assign(org, m, r);
  org.archiveCommittee({ committeeId: c, actorRef: 'test' });

  const before = {
    memberships: org.listMembershipHistory('p-1', c),
    assignments: org.listRoleAssignments(m),
  };
  store.rebuildProjection();
  const after = {
    memberships: org.listMembershipHistory('p-1', c),
    assignments: org.listRoleAssignments(m),
  };
  assert.deepEqual(after, before);
  assert.equal(org.checkInvariants().ok, true);
});

test('X10：并发撤销同一成员，只有一个成功', async (t) => {
  const { org, store } = makeOrg(t, 'committee-x10-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const r = defineRole(org, c, '委员');
  assign(org, m, r);

  // 用两条独立连接模拟并发
  const { openCommittee, MODES } = await import('../../src/index.mjs');
  // 存储层并发仲裁用例：显式关锁（锁会禁止同目录双实例，见 tests/lock/）。
  const second = openCommittee({
    file: store.file, busyTimeoutMs: 3000, mode: MODES.TEST_ONLY, instanceLock: false,
  });
  t.after(() => second.close());

  let ok = 0;
  const codes = [];
  for (const svc of [org, second.__internal.org]) {
    try {
      svc.revokeMembership({ membershipId: m, actorRef: 'test' });
      ok += 1;
    } catch (error) { codes.push(error.code); }
  }

  assert.equal(ok, 1, `应恰好一个成功，实际 ${ok}`);
  assert.equal(codes.length, 1);
  assert.ok(
    ['ORG_MEMBERSHIP_REVOKED', 'ORG_REVISION_CONFLICT'].includes(codes[0]),
    `失败码应为已撤销或版本冲突，实际 ${codes[0]}`,
  );
  assert.equal(org.checkInvariants().ok, true);
});

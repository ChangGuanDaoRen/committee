// Committee 领域测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, mkCommittee, reg, join } from './helpers.mjs';

test('C1：创建顶级委员会', (t) => {
  const { org } = makeOrg(t, 'committee-c1-');
  const id = mkCommittee(org, '合成中央委员会');
  const c = org.getCommittee(id);
  assert.equal(c.parent_id, null);
  assert.equal(c.status, 'active');
  assert.equal(c.charter_revision_ref, null);
});

test('C2：创建下级委员会', (t) => {
  const { org } = makeOrg(t, 'committee-c2-');
  const root = mkCommittee(org, '中央');
  const sub = mkCommittee(org, '下级', root);
  assert.equal(org.getCommittee(sub).parent_id, root);
});

test('C3：多级委员会与树查询', (t) => {
  const { org } = makeOrg(t, 'committee-c3-');
  const root = mkCommittee(org, '中央');
  const l1 = mkCommittee(org, '一级', root);
  const l2 = mkCommittee(org, '二级', l1);
  const l3 = mkCommittee(org, '三级', l2);

  assert.deepEqual(org.getCommitteeAncestors(l3), [l2, l1, root]);
  assert.deepEqual(org.getCommitteeSubtreeIds(root).sort(), [root, l1, l2, l3].sort());

  const tree = org.getCommitteeTree(root);
  assert.equal(tree.committee_id, root);
  assert.equal(tree.children.length, 1);
  assert.equal(tree.children[0].children[0].children[0].committee_id, l3);
});

test('C4：最多一个 active 顶级委员会', (t) => {
  const { org } = makeOrg(t, 'committee-c4-');
  mkCommittee(org, '中央一');
  assert.throws(() => mkCommittee(org, '中央二'),
    (e) => e.code === 'ORG_COMMITTEE_ROOT_ALREADY_EXISTS');
  assert.equal(org.listCommittees().filter((c) => c.parent_id === null).length, 1);
});

test('C5：归档后可以再建新的顶级委员会', (t) => {
  const { org } = makeOrg(t, 'committee-c5-');
  const root1 = mkCommittee(org, '中央一');
  org.archiveCommittee({ committeeId: root1, actorRef: 'test' });
  const root2 = mkCommittee(org, '中央二');
  assert.equal(org.getCommittee(root1).status, 'archived');
  assert.equal(org.getCommittee(root2).status, 'active');
  assert.equal(org.checkInvariants().ok, true);
});

test('C6：自我父级被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-c6-');
  const root = mkCommittee(org, '中央');
  assert.throws(
    () => org.changeCommitteeParent({ committeeId: root, parentCommitteeId: root, actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_SELF_PARENT',
  );
});

test('C7：A→B→A 两节点环被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-c7-');
  const a = mkCommittee(org, 'A');
  const b = mkCommittee(org, 'B', a);
  assert.throws(
    () => org.changeCommitteeParent({ committeeId: a, parentCommitteeId: b, actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_CYCLE',
  );
  assert.equal(org.getCommittee(a).parent_id, null, '被拒绝后父级不变');
});

test('C8：三节点与更长环被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-c8-');
  const a = mkCommittee(org, 'A');
  const b = mkCommittee(org, 'B', a);
  const c = mkCommittee(org, 'C', b);
  const d = mkCommittee(org, 'D', c);

  assert.throws(() => org.changeCommitteeParent({ committeeId: a, parentCommitteeId: c, actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_CYCLE');
  assert.throws(() => org.changeCommitteeParent({ committeeId: b, parentCommitteeId: d, actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_CYCLE');
  assert.throws(() => org.changeCommitteeParent({ committeeId: a, parentCommitteeId: d, actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_CYCLE');
});

test('C9：调整父级成功', (t) => {
  const { org } = makeOrg(t, 'committee-c9-');
  const root = mkCommittee(org, '中央');
  const a = mkCommittee(org, 'A', root);
  const b = mkCommittee(org, 'B', root);
  org.changeCommitteeParent({ committeeId: a, parentCommitteeId: b, actorRef: 'test' });
  assert.equal(org.getCommittee(a).parent_id, b);
  assert.deepEqual(org.getCommitteeAncestors(a), [b, root]);
});

test('C10：不存在的父级被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-c10-');
  assert.throws(
    () => org.createCommittee({ name: 'X', parentCommitteeId: 'no-such', actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_PARENT_INVALID',
  );
});

test('C11：归档父级不能作为新委员会父级', (t) => {
  const { org } = makeOrg(t, 'committee-c11-');
  const root = mkCommittee(org, '中央');
  const a = mkCommittee(org, 'A', root);
  org.archiveCommittee({ committeeId: a, actorRef: 'test' });
  assert.throws(
    () => org.createCommittee({ name: 'X', parentCommitteeId: a, actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_ARCHIVED',
  );
});

test('C12：有 active 子委员会时归档被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-c12-');
  const root = mkCommittee(org, '中央');
  mkCommittee(org, '子', root);
  assert.throws(
    () => org.archiveCommittee({ committeeId: root, actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_HAS_ACTIVE_CHILDREN',
  );
  assert.equal(org.getCommittee(root).status, 'active');
});

test('C13：先归档子委员会，再归档父级成功', (t) => {
  const { org } = makeOrg(t, 'committee-c13-');
  const root = mkCommittee(org, '中央');
  const child = mkCommittee(org, '子', root);
  org.archiveCommittee({ committeeId: child, actorRef: 'test' });
  org.archiveCommittee({ committeeId: root, actorRef: 'test' });
  assert.equal(org.getCommittee(root).status, 'archived');
  assert.equal(org.getCommittee(child).status, 'archived');
  assert.equal(org.checkInvariants().ok, true);
});

test('C14：归档保留历史成员与事件', (t) => {
  const { org, store } = makeOrg(t, 'committee-c14-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const m = join(org, 'p-1', c);
  const eventCountBefore = store.readAllEvents().length;

  org.archiveCommittee({ committeeId: c, actorRef: 'test' });

  // 成员历史保留（状态变为 revoked）
  const history = org.listMembershipHistory('p-1', c);
  assert.equal(history.length, 1);
  assert.equal(history[0].membership_id, m);
  assert.equal(history[0].status, 'revoked');
  // 事件只增不减
  assert.ok(store.readAllEvents().length > eventCountBefore);
});

test('C15：归档后不能加入新成员', (t) => {
  const { org } = makeOrg(t, 'committee-c15-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  org.archiveCommittee({ committeeId: c, actorRef: 'test' });
  assert.throws(() => join(org, 'p-1', c), (e) => e.code === 'ORG_COMMITTEE_ARCHIVED');
});

test('C16：归档后不能定义或任命职务', (t) => {
  const { org } = makeOrg(t, 'committee-c16-');
  reg(org, 'p-1');
  const c = mkCommittee(org, '委员会');
  const role = org.defineRole({ committeeId: c, name: '委员', scope: 'member', actorRef: 'test' }).payload.roleDefinitionId;
  const m = join(org, 'p-1', c);
  org.archiveCommittee({ committeeId: c, actorRef: 'test' });

  assert.throws(
    () => org.defineRole({ committeeId: c, name: '新职务', scope: 'member', actorRef: 'test' }),
    (e) => e.code === 'ORG_COMMITTEE_ARCHIVED',
  );
  assert.throws(
    () => org.assignRole({ membershipId: m, roleDefinitionId: role, assignedBy: 'x', actorRef: 'test' }),
    (e) => e.code === 'ORG_ROLE_ASSIGNMENT_REQUIRES_MEMBERSHIP' || e.code === 'ORG_COMMITTEE_ARCHIVED',
  );
});

test('C17：Projection 重建时发现环必须报错', (t) => {
  const { org, store } = makeOrg(t, 'committee-c17-', { rawAccess: true });
  const a = mkCommittee(org, 'A');
  const b = mkCommittee(org, 'B', a);

  // 绕过领域层直接写投影制造环（模拟数据被外部改坏）
  store.__rawDatabaseForTests.exec('PRAGMA foreign_keys=OFF');
  store.__rawDatabaseForTests.run('UPDATE org_projection_committee SET parent_id = ? WHERE committee_id = ?', b, a);
  store.__rawDatabaseForTests.exec('PRAGMA foreign_keys=ON');

  const check = org.checkInvariants();
  assert.equal(check.ok, false);
  assert.ok(check.problems.some((p) => p.code === 'ORG_COMMITTEE_CYCLE'),
    `应报告环，实际：${JSON.stringify(check.problems)}`);
});

test('C18：深层委员会不爆栈（迭代实现）', (t) => {
  const { org } = makeOrg(t, 'committee-c18-');
  const root = mkCommittee(org, 'L0');
  let cursor = root;
  const depth = 200;
  for (let i = 1; i <= depth; i += 1) {
    cursor = mkCommittee(org, `L${i}`, cursor);
  }
  const ancestors = org.getCommitteeAncestors(cursor);
  assert.equal(ancestors.length, depth);
  const subtree = org.getCommitteeSubtreeIds(root);
  assert.equal(subtree.length, depth + 1);
  assert.equal(org.checkInvariants().ok, true);
});

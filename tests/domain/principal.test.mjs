// Principal 领域测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, reg } from './helpers.mjs';

test('P1：正常注册三种类型', (t) => {
  const { org } = makeOrg(t, 'committee-p1-');
  reg(org, 'p-root', 'user-root', '根（合成）');
  reg(org, 'p-a1', 'agent', '合成 Agent 一');
  reg(org, 'p-s1', 'service', '合成服务一');

  const list = org.listPrincipals();
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((p) => p.kind).sort(), ['agent', 'service', 'user-root']);
  assert.equal(org.getPrincipal('p-a1').display_name, '合成 Agent 一');
});

test('P2：重复 principalId 被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-p2-');
  reg(org, 'p-1');
  assert.throws(() => reg(org, 'p-1'), (e) => e.code === 'ORG_PRINCIPAL_ALREADY_EXISTS');
  assert.equal(org.listPrincipals().length, 1);
});

test('P3：非法 kind 被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-p3-');
  for (const bad of ['human', 'root', 'AGENT', '', null, 123]) {
    assert.throws(
      () => org.registerPrincipal({ principalId: 'p-x', kind: bad, displayName: '名', actorRef: 'test' }),
      (e) => e.code === 'ORG_INVALID_PRINCIPAL_KIND' || e.code === 'ORG_INVALID_INPUT',
      `kind=${String(bad)} 应被拒绝`,
    );
  }
  assert.equal(org.listPrincipals().length, 0);
});

test('P4：空名称被拒绝', (t) => {
  const { org } = makeOrg(t, 'committee-p4-');
  for (const bad of ['', '   ', null, 123]) {
    assert.throws(
      () => org.registerPrincipal({ principalId: 'p-x', kind: 'agent', displayName: bad, actorRef: 'test' }),
      (e) => e.code === 'ORG_INVALID_INPUT',
    );
  }
});

test('P5：最多一个 user-root', (t) => {
  const { org } = makeOrg(t, 'committee-p5-');
  reg(org, 'p-root1', 'user-root', '根一');
  assert.throws(
    () => reg(org, 'p-root2', 'user-root', '根二'),
    (e) => e.code === 'ORG_ROOT_PRINCIPAL_ALREADY_EXISTS',
  );
  assert.equal(org.listPrincipals().filter((p) => p.kind === 'user-root').length, 1);
});

test('P6：多个 agent / service 不受唯一性限制', (t) => {
  const { org } = makeOrg(t, 'committee-p6-');
  for (let i = 0; i < 5; i += 1) reg(org, `p-a${i}`, 'agent', `Agent${i}`);
  for (let i = 0; i < 3; i += 1) reg(org, `p-s${i}`, 'service', `Service${i}`);
  assert.equal(org.listPrincipals().filter((p) => p.kind === 'agent').length, 5);
  assert.equal(org.listPrincipals().filter((p) => p.kind === 'service').length, 3);
});

test('P7：重建投影后 Root 唯一性与主体数据保持', (t) => {
  const { org, store } = makeOrg(t, 'committee-p7-');
  reg(org, 'p-root', 'user-root', '根');
  reg(org, 'p-a1', 'agent', 'Agent 一');
  const before = org.listPrincipals();

  store.rebuildProjection();
  const after = org.listPrincipals();
  assert.deepEqual(after, before);
  assert.equal(org.checkInvariants().ok, true);

  // 重建后仍不能注册第二个 root
  assert.throws(() => reg(org, 'p-root2', 'user-root', '根二'),
    (e) => e.code === 'ORG_ROOT_PRINCIPAL_ALREADY_EXISTS');
});

test('P8：Principal 身份不依赖职务（无职务也可存在）', (t) => {
  const { org } = makeOrg(t, 'committee-p8-');
  reg(org, 'p-a1', 'agent', 'Agent 一');
  const p = org.getPrincipal('p-a1');
  assert.ok(p);
  assert.equal(org.listPrincipalRoles('p-a1').length, 0);
});

test('P9：同一 Principal 可加入多个委员会', (t) => {
  const { org } = makeOrg(t, 'committee-p9-');
  reg(org, 'p-a1');
  // 最多一个 active 顶级委员会，因此建一个顶级 + 一个下级
  const c1 = org.createCommittee({ name: '委员会一', actorRef: 'test' }).payload.committeeId;
  const c2 = org.createCommittee({ name: '委员会二', parentCommitteeId: c1, actorRef: 'test' }).payload.committeeId;
  org.grantMembership({ principalId: 'p-a1', committeeId: c1, actorRef: 'test' });
  org.grantMembership({ principalId: 'p-a1', committeeId: c2, actorRef: 'test' });

  const active = org.listPrincipalMemberships('p-a1').filter((m) => m.status === 'active');
  assert.equal(active.length, 2);
  assert.deepEqual(active.map((m) => m.committee_id).sort(), [c1, c2].sort());
});

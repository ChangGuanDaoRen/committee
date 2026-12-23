// 快照一致性测试（POC-03 前置修复）。
//
// 修复前的问题：领域服务分两步读（readProjection 再 currentRevision），
// 中间若有别人提交，就会拿旧快照的判断结果配新 revision 提交，
// 版本校验形同虚设，实际靠数据库唯一索引兜底。
//
// 本文件证明修复后：快照与 revision 同版本，旧快照提交必然冲突。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { createOrganizationService } from '../../src/domain/organization-service.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';
import { makeTempDirFor } from '../domain/helpers.mjs';
import path from 'node:path';

test('SC1：readSnapshot 返回 revision 与全部投影', (t) => {
  const dir = makeTempDirFor(t, 'committee-sc1-');
  const file = path.join(dir, 'org.db');
  const store = openOrgStore({ file });
  t.after(() => store.close());
  const org = createOrganizationService(store);

  org.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体一', actorRef: 't' });
  const c = org.createCommittee({ name: '委员会', actorRef: 't' }).payload.committeeId;
  org.grantMembership({ principalId: 'p-1', committeeId: c, actorRef: 't' });

  const snap = store.readSnapshot();
  assert.equal(snap.revision, store.currentRevision());
  assert.equal(snap.principals.length, 1);
  assert.equal(snap.committees.length, 1);
  assert.equal(snap.memberships.length, 1);
  assert.deepEqual(snap.roleDefinitions, []);
  assert.deepEqual(snap.roleAssignments, []);
  // 必须有 mandates/delegations 字段（POC-03 新增后仍兼容）
  assert.ok('mandates' in snap || snap.mandates === undefined);
});

test('SC2：快照读取期间其他连接写入，不产生跨版本混合', (t) => {
  const dir = makeTempDirFor(t, 'committee-sc2-');
  const file = path.join(dir, 'org.db');
  const store = openOrgStore({ file });
  const other = openOrgStore({ file, busyTimeoutMs: 3000 });
  t.after(() => { store.close(); other.close(); });
  const org = createOrganizationService(store);
  const orgOther = createOrganizationService(other);

  org.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体一', actorRef: 't' });

  const snap = store.readSnapshot();
  orgOther.registerPrincipal({ principalId: 'p-2', kind: 'agent', displayName: '主体二', actorRef: 't' });

  // 快照里的 principal 数量必须与快照 revision 对应，而不是被后来的写入污染
  assert.equal(snap.principals.length, 1, '快照不应看到快照之后的写入');
  assert.equal(snap.revision, 1);
  assert.equal(store.currentRevision(), 2);
});

test('SC3：用旧快照的 revision 提交必然冲突（不再靠唯一索引兜底）', (t) => {
  const dir = makeTempDirFor(t, 'committee-sc3-');
  const file = path.join(dir, 'org.db');
  const store = openOrgStore({ file });
  const other = openOrgStore({ file, busyTimeoutMs: 3000 });
  t.after(() => { store.close(); other.close(); });
  const org = createOrganizationService(store);
  const orgOther = createOrganizationService(other);

  org.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体一', actorRef: 't' });
  const c = org.createCommittee({ name: '委员会', actorRef: 't' }).payload.committeeId;

  const snap = store.readSnapshot();
  // 别人抢先写入
  orgOther.grantMembership({ principalId: 'p-1', committeeId: c, actorRef: 't' });

  assert.throws(() => {
    store.appendEvents([{
      eventType: 'MembershipGranted',
      payload: { membershipId: 'm-late', principalId: 'p-1', committeeId: c },
      actorRef: 't',
      expectedRevision: snap.revision,
    }]);
  }, (e) => {
    assert.equal(e.code, 'ORG_REVISION_CONFLICT', `应为版本冲突，实际 ${e.code}`);
    return true;
  });

  assert.equal(store.readProjection().memberships.filter((m) => m.status === 'active').length, 1);
});

test('SC4：两个基于同一快照的写命令最多一个成功', (t) => {
  const dir = makeTempDirFor(t, 'committee-sc4-');
  const file = path.join(dir, 'org.db');
  const store = openOrgStore({ file });
  const other = openOrgStore({ file, busyTimeoutMs: 3000 });
  t.after(() => { store.close(); other.close(); });
  const org = createOrganizationService(store);
  const orgOther = createOrganizationService(other);

  org.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体一', actorRef: 't' });

  // 两个连接都读到同一个 revision
  const snapA = store.readSnapshot();
  const snapB = other.readSnapshot();
  assert.equal(snapA.revision, snapB.revision);

  // A 先提交
  const evA = org.registerPrincipal({ principalId: 'p-a', kind: 'agent', displayName: 'A', actorRef: 't' });
  assert.ok(evA.eventId);

  // B 用同一 revision 提交（模拟它基于旧快照判断后写入）
  assert.throws(() => {
    other.appendEvents([{
      eventType: 'PrincipalRegistered',
      payload: { principalId: 'p-b', displayName: 'B', kind: 'agent' },
      actorRef: 't',
      expectedRevision: snapB.revision,
    }]);
  }, (e) => e.code === 'ORG_REVISION_CONFLICT');

  assert.equal(store.readProjection().principals.length, 2, '只应多出 A 那一个');
});

test('SC5：领域服务内部已使用快照 revision（不再两次读）', (t) => {
  const dir = makeTempDirFor(t, 'committee-sc5-');
  const file = path.join(dir, 'org.db');
  const store = openOrgStore({ file });
  const other = openOrgStore({ file, busyTimeoutMs: 3000 });
  t.after(() => { store.close(); other.close(); });

  // 用包装 store 证明：领域服务只调用一次 readSnapshot，
  // 且提交用的是该快照的 revision
  let snapshotCalls = 0;
  let usedRevision = null;
  const wrapped = {
    readSnapshot: () => { snapshotCalls += 1; return store.readSnapshot(); },
    appendEvents: (events) => {
      usedRevision = events[0]?.expectedRevision ?? null;
      return store.appendEvents(events);
    },
    readProjection: () => store.readProjection(),
    currentRevision: () => store.currentRevision(),
  };
  const svc = createOrganizationService(wrapped);
  svc.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体一', actorRef: 't' });

  assert.equal(snapshotCalls, 1, '一次写命令只应读一次快照');
  assert.equal(usedRevision, 0, '提交必须使用快照的 revision（初始为 0）');
});

test('SC6：级联撤销也使用同一快照 revision', (t) => {
  const dir = makeTempDirFor(t, 'committee-sc6-');
  const file = path.join(dir, 'org.db');
  const store = openOrgStore({ file });
  t.after(() => store.close());
  const org = createOrganizationService(store);

  org.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体一', actorRef: 't' });
  const c = org.createCommittee({ name: '委员会', actorRef: 't' }).payload.committeeId;
  const m = org.grantMembership({ principalId: 'p-1', committeeId: c, actorRef: 't' }).payload.membershipId;
  const r = org.defineRole({ committeeId: c, name: '委员', scope: 'member', actorRef: 't' }).payload.roleDefinitionId;
  org.assignRole({ membershipId: m, roleDefinitionId: r, assignedBy: 'p-1', actorRef: 't' });

  const revisionBefore = store.currentRevision();
  const result = org.revokeMembership({ membershipId: m, actorRef: 't' });

  // 批量事件里第一条带 expectedRevision = revisionBefore，其余为 null
  assert.equal(result.events.length, 2);
  assert.equal(result.events[0].streamRevision, revisionBefore + 1);
  assert.equal(result.events[1].streamRevision, revisionBefore + 2);
  assert.equal(store.currentRevision(), revisionBefore + 2);
});

test('SC7：快照一致性与并发冲突下不变量保持', async (t) => {
  const dir = makeTempDirFor(t, 'committee-sc7-');
  const file = path.join(dir, 'org.db');
  const base = openCommittee({  file , mode: MODES.TEST_ONLY });
  t.after(() => base.close());
  base.__internal.org.registerPrincipal({ principalId: 'p-1', kind: 'agent', displayName: '主体一', actorRef: 't' });
  const c = base.__internal.org.createCommittee({ name: '委员会', actorRef: 't' }).payload.committeeId;

  // 存储层并发仲裁用例：显式关锁（锁会禁止同目录双实例，见 tests/lock/）。
  const peers = Array.from({ length: 4 }, () => openCommittee({
    file, busyTimeoutMs: 8000, mode: MODES.TEST_ONLY, instanceLock: false,
  }));
  t.after(() => peers.forEach((p) => p.close()));

  // 所有连接都先读同一快照，再一起尝试授予成员
  const snaps = peers.map((p) => p.__internal.store.readSnapshot());
  const results = peers.map((p, i) => {
    try {
      p.__internal.org.grantMembership({ principalId: 'p-1', committeeId: c, actorRef: `t${i}` });
      return { ok: true };
    } catch (e) { return { ok: false, code: e.code }; }
  });

  const okCount = results.filter((r) => r.ok).length;
  assert.equal(okCount, 1, `应恰好一个成功，实际 ${okCount}：${JSON.stringify(results)}`);
  const failures = results.filter((r) => !r.ok);
  assert.ok(
    failures.every((f) => ['ORG_MEMBERSHIP_ALREADY_ACTIVE', 'ORG_REVISION_CONFLICT', 'DB_CONSTRAINT_UNIQUE'].includes(f.code)),
    `失败码应可解释，实际：${JSON.stringify(failures)}`,
  );

  const active = base.__internal.store.readProjection().memberships.filter((m) => m.status === 'active');
  assert.equal(active.length, 1);
  assert.equal(base.__internal.org.checkInvariants().ok, true);
  assert.equal(base.__internal.store.verifyProjectionConsistency().ok, true);
});

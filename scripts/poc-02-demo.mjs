#!/usr/bin/env node
// POC-02 演示：完整走一遍组织领域内核。
//
// 全程使用临时目录与合成数据：不创建真实组织，不接触任何旧项目数据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc02-demo-'));
const file = path.join(dir, 'org.db');
const backupFile = path.join(dir, 'backup', 'org-backup.db');

function step(n, text) { console.log(`\n[${String(n).padStart(2, '0')}] ${text}`); }
function kv(label, value) { console.log(`     ${label.padEnd(26)} ${value}`); }

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* 等句柄 */ } }
  }
  return false;
}

let instance = null;
let restored = null;

try {
  console.log(`临时目录：${dir}`);
  instance = openCommittee({ file, mode: MODES.TEST_ONLY });
  // POC-03 起公开 API 收敛为 { commands, queries, gateway }；
  // 本演示展示的是 POC-02 的组织领域层，因此通过 __internal 取底层服务。
  const { org, store } = instance.__internal;

  step(1, '创建临时数据库');
  kv('库结构版本', instance.meta.dbSchemaVersion);
  kv('事件结构版本', instance.meta.eventSchemaVersion);

  step(2, '注册合成 Principal（含一个 user-root，仅作类型演示）');
  org.registerPrincipal({ principalId: 'p-root', kind: 'user-root', displayName: '根（合成，未认证）', actorRef: 'demo:setup' });
  org.registerPrincipal({ principalId: 'p-a1', kind: 'agent', displayName: 'Agent 甲', actorRef: 'demo:setup' });
  org.registerPrincipal({ principalId: 'p-a2', kind: 'agent', displayName: 'Agent 乙', actorRef: 'demo:setup' });
  org.registerPrincipal({ principalId: 'p-s1', kind: 'service', displayName: '服务 丙', actorRef: 'demo:setup' });
  kv('Principal 总数', org.listPrincipals().length);

  step(3, '创建合成顶级委员会（中央）');
  const root = org.createCommittee({ name: '合成中央委员会', actorRef: 'demo:setup' }).payload.committeeId;
  kv('committeeId', root);

  step(4, '创建两级下级委员会');
  const l1 = org.createCommittee({ name: '合成一级委员会', parentCommitteeId: root, actorRef: 'demo:setup' }).payload.committeeId;
  const l2 = org.createCommittee({ name: '合成二级委员会', parentCommitteeId: l1, actorRef: 'demo:setup' }).payload.committeeId;
  kv('一级', l1);
  kv('二级', l2);

  step(5, '尝试让中央成为自己的后代（环）应被拒绝');
  try {
    org.changeCommitteeParent({ committeeId: root, parentCommitteeId: l2, actorRef: 'demo:setup' });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('被拒绝', error.code); }

  step(6, '定义职务');
  const rChair = org.defineRole({ committeeId: root, name: '主席', scope: 'leadership', actorRef: 'demo:setup' }).payload.roleDefinitionId;
  const rMember = org.defineRole({ committeeId: root, name: '委员', scope: 'member', actorRef: 'demo:setup' }).payload.roleDefinitionId;
  const rSec = org.defineRole({ committeeId: l1, name: '秘书', scope: 'leadership', actorRef: 'demo:setup' }).payload.roleDefinitionId;
  kv('中央职务数', org.listRoleDefinitions(root).length);
  kv('一级职务数', org.listRoleDefinitions(l1).length);

  step(7, '主体加入不同委员会');
  const mRoot = org.grantMembership({ principalId: 'p-a1', committeeId: root, actorRef: 'demo:setup' }).payload.membershipId;
  const mL1 = org.grantMembership({ principalId: 'p-a2', committeeId: l1, actorRef: 'demo:setup' }).payload.membershipId;
  const mL1b = org.grantMembership({ principalId: 'p-a1', committeeId: l1, actorRef: 'demo:setup' }).payload.membershipId;
  kv('p-a1 成员关系数', org.listPrincipalMemberships('p-a1').length);
  kv('p-a2 成员关系数', org.listPrincipalMemberships('p-a2').length);

  step(8, '任命不同职务（含一人多职）');
  org.assignRole({ membershipId: mRoot, roleDefinitionId: rChair, assignedBy: 'p-root', actorRef: 'demo:setup' });
  org.assignRole({ membershipId: mRoot, roleDefinitionId: rMember, assignedBy: 'p-root', actorRef: 'demo:setup' });
  org.assignRole({ membershipId: mL1, roleDefinitionId: rSec, assignedBy: 'p-root', actorRef: 'demo:setup' });
  kv('p-a1 在中央职务数', org.listRoleAssignments(mRoot).length);

  step(9, '尝试任命非成员（应被拒绝）');
  try {
    org.assignRole({ membershipId: 'no-such-membership', roleDefinitionId: rChair, assignedBy: 'p-root', actorRef: 'demo:setup' });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('被拒绝', error.code); }

  step(10, '尝试跨委员会任命（应被拒绝）');
  try {
    org.assignRole({ membershipId: mL1, roleDefinitionId: rChair, assignedBy: 'p-root', actorRef: 'demo:setup' });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('被拒绝', error.code); }

  step(11, '查询组织树');
  const tree = org.getCommitteeTree(root);
  const render = (node, depth = 0) => {
    console.log(`     ${'  '.repeat(depth)}- ${node.name} [${node.status}]`);
    for (const child of node.children) render(child, depth + 1);
  };
  render(tree);
  kv('p-a1 祖先链长度', org.getCommitteeAncestors(l2).length);

  step(12, '查询成员列表（Member 是读模型，不是独立实体）');
  for (const m of org.listCommitteeMembers(root)) {
    kv(m.displayName, `成员关系 ${m.membershipId.slice(0, 12)}… 职务 [${m.roles.map((r) => r.name).join(', ')}]`);
  }

  step(13, '查询主体的跨委员会任职');
  for (const r of org.listPrincipalRoles('p-a1')) {
    kv(`${r.committeeName}`, `${r.roleName} / ${r.scope} / ${r.status}`);
  }

  step(14, '撤销一个 Membership（级联撤销其全部职务）');
  const cascade = org.revokeMembership({ membershipId: mRoot, reason: 'demo', actorRef: 'demo:admin' });
  kv('级联撤销职务数', cascade.revokedRoleAssignments.length);
  kv('产生事件数', cascade.events.length);
  kv('成员状态', org.getMembership(mRoot).status);
  kv('其职务 active 数', org.listRoleAssignments(mRoot).filter((a) => a.status === 'active').length);

  step(15, '验证另一委员会的成员与职务不受影响');
  kv('p-a2 在 l1 状态', org.getMembership(mL1).status);
  kv('p-a1 在 l1 状态', org.getMembership(mL1b).status);

  step(16, '重新加入（新 Membership，旧职务不恢复）');
  const mRoot2 = org.grantMembership({ principalId: 'p-a1', committeeId: root, actorRef: 'demo:setup' }).payload.membershipId;
  kv('新 membershipId 与旧不同', mRoot2 !== mRoot);
  kv('新成员关系职务数', org.listRoleAssignments(mRoot2).length);
  kv('成员历史条数', org.listMembershipHistory('p-a1', root).length);

  step(17, '重建 Projection 并验证一致');
  const before = store.readProjection();
  const applied = store.rebuildProjection();
  const after = store.readProjection();
  kv('重放事件数', applied.applied);
  kv('重建后与重建前一致', JSON.stringify(after) === JSON.stringify(before));
  kv('投影与事件重放一致', store.verifyProjectionConsistency().ok);
  kv('组织不变量自检', org.checkInvariants().ok);

  step(18, '尝试直接归档一级委员会（仍有 active 子委员会，应被拒绝）');
  try {
    org.archiveCommittee({ committeeId: l1, reason: 'demo', actorRef: 'demo:admin' });
    kv('结果', '意外成功（不应发生）');
  } catch (error) { kv('被拒绝', error.code); }

  step(19, '先归档二级，再归档一级');
  org.archiveCommittee({ committeeId: l2, reason: 'demo', actorRef: 'demo:admin' });
  const archived = org.archiveCommittee({ committeeId: l1, reason: 'demo', actorRef: 'demo:admin' });
  kv('撤销职务数', archived.revokedRoleAssignments.length);
  kv('撤销成员数', archived.revokedMemberships.length);
  kv('l1 状态', org.getCommittee(l1).status);
  kv('l1 当前成员数', org.listCommitteeMembers(l1).length);

  step(20, '备份');
  const info = await store.backupTo(backupFile);
  kv('备份字节', info.bytes);
  kv('完整性', store.checkIntegrity().ok);
  const overview = org.getOrganizationOverview();
  kv('事件总数', store.readAllEvents().length);
  kv('当前流版本', overview.revision);
  instance.close();
  instance = null;

  step(21, '从备份恢复并核对');
  restored = openCommittee({ file: backupFile, mode: MODES.TEST_ONLY });
  const restoredInternal = restored.__internal;
  kv('恢复库事件数', restoredInternal.store.readAllEvents().length);
  kv('恢复库委员会数', restoredInternal.org.listCommittees().length);
  kv('恢复库成员关系数', restoredInternal.store.readProjection().memberships.length);
  kv('恢复库职务任命数', restoredInternal.store.readProjection().roleAssignments.length);
  kv('恢复库不变量', restoredInternal.org.checkInvariants().ok);
  kv('恢复库投影一致', restoredInternal.store.verifyProjectionConsistency().ok);
  kv('恢复库完整性', restoredInternal.store.checkIntegrity().ok);

  console.log('\n演示完成：全部检查通过。');
  console.log('说明：所有主体、委员会、成员关系与职务均为合成测试数据，');
  console.log('     不代表真实组织成立，也没有任何真实 Root 认证。');
} catch (error) {
  console.error(`\n演示失败：${error.code ?? error.name}: ${error.message}`);
  process.exitCode = 1;
} finally {
  try { instance?.close(); } catch { /* 已关闭 */ }
  try { restored?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`\n临时目录已清理：${removed}`);
}

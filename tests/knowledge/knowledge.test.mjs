// Knowledge Domain 测试（POC-06）。
//
// 覆盖六类空间、版本、Blob、引用、权限矩阵、搜索过滤、备份恢复、完整性。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { openContentStore } from '../../src/knowledge/content-store.mjs';
import { openKnowledgeStore } from '../../src/knowledge/knowledge-store.mjs';

const KNOWLEDGE_ACTIONS = [
  'knowledge.item.create', 'knowledge.item.read', 'knowledge.item.version.add',
  'knowledge.item.archive', 'knowledge.item.search',
  'knowledge.reference.link', 'knowledge.official.link',
];

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

async function setup(t, prefix, { memberCount = 2, actions = KNOWLEDGE_ACTIONS } = {}) {
  const dir = tmp(t, prefix);
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关闭 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const rootCtx = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const members = [];
  for (let i = 1; i <= memberCount; i += 1) {
    const principalId = `p${i}`;
    c.commands.registerPrincipal(rootCtx, { principalId, kind: 'agent', displayName: `P${i}` });
    const membershipId = c.commands.grantMembership(rootCtx, {
      principalId, committeeId: seed.committeeId,
    }).payload.membershipId;
    const mandate = c.commands.issueMandate(rootCtx, {
      granteePrincipalId: principalId,
      committeeId: seed.committeeId,
      membershipId,
      actions,
      toolIds: [],
      // 不声明 dataDomains：本组测试聚焦知识归属与版本语义，
      // dataDomains 语义由 security/api-boundary 的 AB11 单独验证。
      resourceScope: {
        resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
      },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 3600000).toISOString(),
    });
    members.push({
      principalId, membershipId, mandateId: mandate.payload.mandateId,
      ctx: await c.authenticator.authenticate({ principalId }),
    });
  }
  return { c, dir, seed, rootCtx, members };
}

// ---- 六类空间 ----

test('KN1：personal_private 创建与读取', async (t) => {
  const { c, members } = await setup(t, 'committee-kn1-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: '我的笔记', content: 'hello',
    contentType: 'text/plain', ownerPrincipalId: 'p1', classification: 'confidential',
  });
  assert.ok(it.itemId);
  assert.match(it.contentHash, /^[0-9a-f]{64}$/);
  const got = c.knowledge.getItem(members[0].ctx, it.itemId);
  assert.equal(got.title, '我的笔记');
  assert.equal(c.knowledge.readContent(members[0].ctx, it.itemId).content, 'hello');
});

test('KN2：personal_private 他人不可读', async (t) => {
  const { c, members } = await setup(t, 'committee-kn2-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'x',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  assert.throws(() => c.knowledge.getItem(members[1].ctx, it.itemId),
    (e) => ['KNOWLEDGE_OWNER_REQUIRED', 'AUTH_POLICY_DENIED'].includes(e.code));
});

test('KN3：member_memory 绑定 owner', async (t) => {
  const { c, members } = await setup(t, 'committee-kn3-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'member_memory', title: '经验', content: '记得先备份',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  assert.equal(c.knowledge.readContent(members[0].ctx, it.itemId).content, '记得先备份');
  assert.throws(() => c.knowledge.readContent(members[1].ctx, it.itemId));
});

test('KN4：committee_knowledge 需要委员会成员', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-kn4-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'committee_knowledge', title: '委员会资料', content: '内容',
    contentType: 'text/plain', committeeId: seed.committeeId,
  });
  assert.equal(c.knowledge.getItem(members[1].ctx, it.itemId).title, '委员会资料');
});

test('KN5：role_memory 需要 active RoleAssignment', async (t) => {
  const { c, seed, rootCtx, members } = await setup(t, 'committee-kn5-');
  const roleId = c.commands.defineRole(rootCtx, {
    committeeId: seed.committeeId, name: '记录员', scope: 'member',
  }).payload.roleDefinitionId;

  // 没有任命 → 不能创建
  assert.throws(() => c.knowledge.createItem(members[0].ctx, {
    kind: 'role_memory', title: '职务记忆', content: 'x',
    contentType: 'text/plain', committeeId: seed.committeeId, roleDefinitionId: roleId,
  }), (e) => e.code === 'KNOWLEDGE_ROLE_ASSIGNMENT_REQUIRED');

  // 任命后可以创建
  const assignmentId = c.commands.assignRole(rootCtx, {
    membershipId: members[0].membershipId, roleDefinitionId: roleId,
  }).payload.roleAssignmentId;
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'role_memory', title: '职务记忆', content: '交接说明',
    contentType: 'text/plain', committeeId: seed.committeeId, roleDefinitionId: roleId,
  });
  assert.ok(it.itemId);

  // 撤销任命后立即失去访问
  c.commands.revokeRoleAssignment(rootCtx, { roleAssignmentId: assignmentId });
  assert.throws(() => c.knowledge.getItem(members[0].ctx, it.itemId),
    (e) => ['KNOWLEDGE_ROLE_ASSIGNMENT_REQUIRED', 'AUTH_POLICY_DENIED'].includes(e.code));
});

test('KN6：official_archive 引用真实 Decision', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-kn6-', {
    actions: [...KNOWLEDGE_ACTIONS,
      'governance.meeting.create', 'governance.meeting.open',
      'governance.meeting.attendance.record', 'governance.proposal.submit',
      'governance.vote.open', 'governance.vote.cast', 'governance.vote.close',
      'governance.decision.read'],
  });
  const { CANDIDATE_SIMPLE_MAJORITY_V1_REF: REF } = await import('../../src/governance/policy/candidate-simple-majority-v1.mjs');
  const mt2 = c.governance.scheduleMeeting(members[0].ctx, {
    committeeId: seed.committeeId, title: '档案会议',
    ruleSetId: REF.ruleSetId, ruleSetVersion: REF.ruleSetVersion, ruleSetFingerprint: REF.ruleSetFingerprint,
  });
  c.governance.openMeeting(members[0].ctx, { meetingId: mt2.meetingId });
  c.governance.recordAttendance(members[0].ctx, { meetingId: mt2.meetingId, membershipId: members[0].membershipId });
  const pr = c.governance.submitProposal(members[0].ctx, { meetingId: mt2.meetingId, title: 'P' });
  const vo = c.governance.openVote(members[0].ctx, { proposalId: pr.proposalId });
  c.governance.castVote(members[0].ctx, { voteId: vo.voteId, choice: 'for' });
  const closed = c.governance.closeVote(members[0].ctx, { voteId: vo.voteId });

  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'official_archive', title: '决议档案', content: '引用决议',
    contentType: 'text/plain', committeeId: seed.committeeId,
    sourceRef: `org:decision:${closed.decisionId}`,
  });
  assert.ok(it.itemId);
  const refs = c.knowledge.listReferences(members[0].ctx, it.itemId);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].sourceType, 'org:decision');
});

test('KN7：official_archive 引用不存在的源被拒', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-kn7-');
  assert.throws(() => c.knowledge.createItem(members[0].ctx, {
    kind: 'official_archive', title: 'X', content: 'x',
    contentType: 'text/plain', committeeId: seed.committeeId,
    sourceRef: 'org:decision:dcs-not-exist',
  }), (e) => ['KNOWLEDGE_SOURCE_NOT_FOUND', 'AUTH_POLICY_DENIED'].includes(e.code));
});

// ---- 版本 ----

test('KN8：版本追加保留历史', async (t) => {
  const { c, members } = await setup(t, 'committee-kn8-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'v1',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  const v2 = c.knowledge.addVersion(members[0].ctx, {
    itemId: it.itemId, content: 'v2', changeSummary: '更新',
  });
  assert.equal(v2.version, 2);
  assert.equal(c.knowledge.readContent(members[0].ctx, it.itemId, 1).content, 'v1');
  assert.equal(c.knowledge.readContent(members[0].ctx, it.itemId, 2).content, 'v2');
  assert.equal(c.knowledge.listVersions(members[0].ctx, it.itemId).length, 2);
});

test('KN9：归档后不能追加版本，历史仍可读', async (t) => {
  const { c, members } = await setup(t, 'committee-kn9-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'v1',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  c.knowledge.archiveItem(members[0].ctx, { itemId: it.itemId });
  assert.throws(() => c.knowledge.addVersion(members[0].ctx, {
    itemId: it.itemId, content: 'v2',
  }), (e) => e.code === 'KNOWLEDGE_ITEM_ARCHIVED');
  assert.equal(c.knowledge.readContent(members[0].ctx, it.itemId, 1).content, 'v1');
});

// ---- 内容安全 ----

test('KN10：拒绝 HTML / SVG / 脚本内容类型', async (t) => {
  const { c, members } = await setup(t, 'committee-kn10-');
  for (const bad of ['text/html', 'image/svg+xml', 'text/javascript']) {
    assert.throws(() => c.knowledge.createItem(members[0].ctx, {
      kind: 'personal_private', title: 'X', content: 'x',
      contentType: bad, ownerPrincipalId: 'p1',
    }), (e) => e.code === 'KNOWLEDGE_INVALID_CONTENT_TYPE', `${bad} 应被拒绝`);
  }
});

test('KN11：超大文本被拒绝', async (t) => {
  const { c, members } = await setup(t, 'committee-kn11-');
  assert.throws(() => c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'X', content: 'x'.repeat(1024 * 1024 + 1),
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  }), (e) => e.code === 'KNOWLEDGE_CONTENT_TOO_LARGE');
});

// ---- 归属混淆 ----

test('KN12：owner-only 空间带 committeeId 被拒', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-kn12-');
  assert.throws(() => c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'X', content: 'x',
    contentType: 'text/plain', ownerPrincipalId: 'p1', committeeId: seed.committeeId,
  }), (e) => ['KNOWLEDGE_SCOPE_MISMATCH', 'AUTH_POLICY_DENIED'].includes(e.code));
});

test('KN13：committee_knowledge 带 ownerPrincipalId 被拒', async (t) => {
  const { c, seed, members } = await setup(t, 'committee-kn13-');
  assert.throws(() => c.knowledge.createItem(members[0].ctx, {
    kind: 'committee_knowledge', title: 'X', content: 'x',
    contentType: 'text/plain', committeeId: seed.committeeId, ownerPrincipalId: 'p1',
  }), (e) => ['KNOWLEDGE_SCOPE_MISMATCH', 'AUTH_POLICY_DENIED'].includes(e.code));
});

// ---- 搜索 ----

test('KN14：搜索只返回有权查看的项', async (t) => {
  const { c, members } = await setup(t, 'committee-kn14-');
  // p1 建两条私有
  c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'p1 的笔记 A', content: 'a',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'p1 的笔记 B', content: 'b',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  // p2 搜不到
  const r2 = c.knowledge.search(members[1].ctx, { query: 'p1 的笔记' });
  assert.equal(r2.returned, 0, 'p2 不应看到 p1 的私有知识');
  // p1 能搜到
  const r1 = c.knowledge.search(members[0].ctx, { query: 'p1 的笔记' });
  assert.equal(r1.returned, 2);
});

test('KN15：搜索结果不泄漏总数', async (t) => {
  const { c, members } = await setup(t, 'committee-kn15-');
  for (let i = 0; i < 3; i += 1) {
    c.knowledge.createItem(members[0].ctx, {
      kind: 'personal_private', title: `私密 ${i}`, content: 'x',
      contentType: 'text/plain', ownerPrincipalId: 'p1',
    });
  }
  const r = c.knowledge.search(members[1].ctx, { query: '私密' });
  assert.equal(r.returned, 0);
  assert.equal(r.truncated, false);
  // 没有 totalCount 字段泄漏全库数量
  assert.equal('total' in r, false);
});

// ---- 授权 ----

test('KN16：无知识授权被拒', async (t) => {
  const { c, members } = await setup(t, 'committee-kn16-', { actions: ['tool.invoke.read'] });
  assert.throws(() => c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'X', content: 'x',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('KN17：撤销 Mandate 后立即失效', async (t) => {
  const { c, rootCtx, members } = await setup(t, 'committee-kn17-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'X', content: 'x',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  c.commands.revokeMandate(rootCtx, { mandateId: members[0].mandateId });
  assert.throws(() => c.knowledge.getItem(members[0].ctx, it.itemId),
    (e) => e.code === 'AUTH_POLICY_DENIED');
});

test('KN18：伪造 ActorContext 被拒', async (t) => {
  const { c } = await setup(t, 'committee-kn18-');
  const forged = { principalId: 'p1', sessionId: 'x', expiresAtMs: Date.now() + 60000 };
  assert.throws(() => c.knowledge.createItem(forged, {
    kind: 'personal_private', title: 'X', content: 'x',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  }), (e) => e.code === 'AUTH_ACTOR_CONTEXT_FORGED');
});

// ---- 存储与完整性 ----

test('KN19：投影重建一致', async (t) => {
  const { c, members } = await setup(t, 'committee-kn19-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'v1',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  c.knowledge.addVersion(members[0].ctx, { itemId: it.itemId, content: 'v2' });

  assert.equal(c.__internal.knowledgeStore.verifyProjectionConsistency().ok, true);
  const before = c.__internal.knowledgeStore.listItems();
  c.__internal.knowledgeStore.rebuildProjection();
  assert.deepEqual(c.__internal.knowledgeStore.listItems(), before);
});

test('KN20：完整性检查通过', async (t) => {
  const { c, members } = await setup(t, 'committee-kn20-');
  c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'x',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  assert.equal(c.__internal.knowledgeStore.checkIntegrity().ok, true);
});

test('KN21：备份与恢复（含 Blob 校验）', async (t) => {
  const { c, dir, members } = await setup(t, 'committee-kn21-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'backup me',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });

  const backupDir = path.join(dir, 'backup');
  const backup = await c.__internal.knowledgeBackup(backupDir);
  assert.equal(backup.manifest.blobs.length, 1);
  assert.equal(backup.manifest.stats.blobCount, 1);

  const verified = c.__internal.knowledgeVerifyBackup(backupDir);
  assert.equal(verified.ok, true);

  // 篡改 Blob 后校验必须失败
  const blobPath = path.join(backupDir, 'content', 'sha256', it.contentHash.slice(0, 2), it.contentHash);
  fs.writeFileSync(blobPath, 'tampered');
  assert.throws(() => c.__internal.knowledgeVerifyBackup(backupDir),
    (e) => e.code === 'KNOWLEDGE_RESTORE_VERIFY_FAILED');
});

test('KN22：Blob 篡改被检测', async (t) => {
  const { c, dir, members } = await setup(t, 'committee-kn22-');
  const it = c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'original',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  const blobPath = path.join(dir, 'knowledge', 'content', 'sha256',
    it.contentHash.slice(0, 2), it.contentHash);
  fs.writeFileSync(blobPath, 'tampered');
  assert.throws(() => c.knowledge.readContent(members[0].ctx, it.itemId),
    (e) => e.code === 'KNOWLEDGE_BLOB_HASH_MISMATCH');
});

test('KN23：孤儿 Blob 检测不自动删除', async (t) => {
  const { c, dir, members } = await setup(t, 'committee-kn23-');
  c.knowledge.createItem(members[0].ctx, {
    kind: 'personal_private', title: 'T', content: 'referenced',
    contentType: 'text/plain', ownerPrincipalId: 'p1',
  });
  // 手工放一个未被引用的 Blob
  const orphanHash = 'f'.repeat(64);
  const orphanPath = path.join(dir, 'knowledge', 'content', 'sha256', 'ff', orphanHash);
  fs.mkdirSync(path.dirname(orphanPath), { recursive: true });
  fs.writeFileSync(orphanPath, 'orphan');

  const r = c.__internal.knowledgeOrphans();
  assert.ok(r.orphans.includes(orphanHash));
  assert.ok(fs.existsSync(orphanPath), '孤儿 Blob 不得被自动删除');
});

test('KN24：Blob 路径穿越被拒绝', (t) => {
  const dir = tmp(t, 'committee-kn24-');
  const cs = openContentStore({ root: dir });
  for (const bad of ['../../etc/passwd', '..', 'ab/../../x', 'not-a-hash']) {
    assert.throws(() => cs.read(bad), (e) => e.code === 'KNOWLEDGE_BLOB_PATH_INVALID', `${bad} 应被拒绝`);
  }
});

test('KN25：高版本知识库拒绝打开', (t) => {
  const dir = tmp(t, 'committee-kn25-');
  const file = path.join(dir, 'knowledge.db');
  const s = openKnowledgeStore({ file });
  s.__rawDatabaseForTests.run('PRAGMA user_version = 999');
  s.close();
  assert.throws(() => openKnowledgeStore({ file }), (e) => e.code === 'KNOWLEDGE_DB_SCHEMA_TOO_NEW');
});

test('KN26：事件只追加（UPDATE/DELETE 被拒）', (t) => {
  const dir = tmp(t, 'committee-kn26-');
  const s = openKnowledgeStore({ file: path.join(dir, 'knowledge.db') });
  s.appendEvent({
    eventType: 'KnowledgeItemCreated', actorRef: 'principal:p1',
    payload: {
      itemId: 'ki-1', kind: 'personal_private', title: 'T', summary: '',
      contentType: 'text/plain', classification: 'confidential',
      ownerPrincipalId: 'p1', versionId: 'kv-1',
      contentHash: 'a'.repeat(64), contentSize: 1, createdBy: 'principal:p1',
    },
  });
  const db = s.__rawDatabaseForTests;
  assert.throws(() => db.run("UPDATE knowledge_event SET event_type = 'X'"));
  assert.throws(() => db.run('DELETE FROM knowledge_event'));
  s.close();
});

test('KN27：幂等键冲突被拒', (t) => {
  const dir = tmp(t, 'committee-kn27-');
  const s = openKnowledgeStore({ file: path.join(dir, 'knowledge.db') });
  const payload = {
    itemId: 'ki-1', kind: 'personal_private', title: 'T', summary: '',
    contentType: 'text/plain', classification: 'confidential',
    ownerPrincipalId: 'p1', versionId: 'kv-1',
    contentHash: 'a'.repeat(64), contentSize: 1, createdBy: 'principal:p1',
  };
  s.appendEvent({ eventType: 'KnowledgeItemCreated', actorRef: 'principal:p1', payload, idempotencyKey: 'k1' });
  assert.throws(() => s.appendEvent({
    eventType: 'KnowledgeItemCreated', actorRef: 'principal:p1',
    payload: { ...payload, title: 'CHANGED' }, idempotencyKey: 'k1',
  }), (e) => e.code === 'KNOWLEDGE_IDEMPOTENCY_CONFLICT');
  s.close();
});

test('KN28：未知事件类型被拒', (t) => {
  const dir = tmp(t, 'committee-kn28-');
  const s = openKnowledgeStore({ file: path.join(dir, 'knowledge.db') });
  assert.throws(() => s.appendEvent({
    eventType: 'KnowledgeHacked', actorRef: 'principal:p1', payload: {},
  }), (e) => e.code === 'KNOWLEDGE_INVALID_INPUT');
  s.close();
});

test('KN29：expectedRevision 冲突被拒', (t) => {
  const dir = tmp(t, 'committee-kn29-');
  const s = openKnowledgeStore({ file: path.join(dir, 'knowledge.db') });
  s.appendEvent({
    eventType: 'KnowledgeItemCreated', actorRef: 'principal:p1',
    payload: {
      itemId: 'ki-1', kind: 'personal_private', title: 'T', summary: '',
      contentType: 'text/plain', classification: 'confidential',
      ownerPrincipalId: 'p1', versionId: 'kv-1',
      contentHash: 'a'.repeat(64), contentSize: 1, createdBy: 'principal:p1',
    },
  });
  assert.throws(() => s.appendEvent({
    eventType: 'KnowledgeItemArchived', actorRef: 'principal:p1',
    payload: { itemId: 'ki-1' },
  }, { expectedRevision: 0 }), (e) => e.code === 'KNOWLEDGE_REVISION_CONFLICT');
  s.close();
});

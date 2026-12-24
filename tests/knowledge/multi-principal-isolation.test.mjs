// 多主体 / 多委员会 知识隔离测试（POC-11）。
//
// 全部使用合成组织与合成 Vault；不注册真实 Root、不建立真实成员。
//
// 证明：来源级作用域（sourceIds）、项目归属不等于授权、撤销立即生效、
// 图谱与 WorkPackage 不泄漏无权文档。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

const KNOWLEDGE_ACTIONS = [
  'knowledge.source.read', 'knowledge.document.read',
  'knowledge.document.create', 'knowledge.change.propose',
  'knowledge.change.apply', 'knowledge.audit.read',
  'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage',
  'knowledge.item.read', 'knowledge.item.search', 'knowledge.item.create',
];


/** 断言被拒绝：门面可能在同步阶段抛（门禁在进服务之前），也可能返回 rejected promise。 */
async function assertDenied(fn, expectedCodes = ['AUTH_POLICY_DENIED']) {
  try {
    await fn();
  } catch (error) {
    assert.ok(expectedCodes.includes(error?.code),
      `期望错误码 ${expectedCodes.join('/')}，实际 ${error?.code}: ${error?.message}`);
    return;
  }
  assert.fail('应当被拒绝，但调用成功了');
}

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

async function setup(t) {
  const dir = tmpDir(t, 'committee-mp-');

  let clockMs = Date.now();
  const clock = () => clockMs;

  const vaultA = createFakeVault({
    name: 'Vault A',
    files: {
      '03-Projects/项目A.md': '# 项目A\n#project',
      'draft-free.md': '# a',
    },
  });
  const vaultB = createFakeVault({
    name: 'Vault B',
    files: {
      '03-Projects/项目B.md': '# 项目B\n#project',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vaultA, vaultB] });

  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false, now: clock,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [
        {
          sourceId: 'vault-a', vaultName: 'Vault A', displayName: 'A 库',
          accessMode: 'agent_write',
          capabilities: { read: true, search: true, backlinks: true, create: true, append: true, update: true },
        },
        {
          sourceId: 'vault-b', vaultName: 'Vault B', displayName: 'B 库',
          accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true },
        },
      ],
      projects: [
        { projectId: 'proj-a', displayName: '项目A', primarySourceId: 'vault-a', documentPatterns: ['03-Projects/'] },
        { projectId: 'proj-b', displayName: '项目B', primarySourceId: 'vault-b', documentPatterns: ['03-Projects/'] },
      ],
    },
  });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });

  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  clockMs = Date.now();
  const now = clockMs;

  // 第二个委员会
  // 领域不变量：顶级委员会只有一个；第二个委员会建为子委员会。
  // 两者仍是不同的 committeeId → 成员关系与授权仍然按委员会隔离。
  const committee2 = c.commands.createCommittee(root, {
    name: '第二委员会', parentCommitteeId: seed.committeeId,
  }).payload.committeeId;

  // 合成主体：alice / bob / carol
  for (const p of ['alice', 'bob', 'carol']) {
    c.commands.registerPrincipal(root, { principalId: p, kind: 'agent', displayName: p });
  }
  const aliceM = c.commands.grantMembership(root, { principalId: 'alice', committeeId: seed.committeeId }).payload.membershipId;
  const bobM = c.commands.grantMembership(root, { principalId: 'bob', committeeId: committee2 }).payload.membershipId;
  const carolM1 = c.commands.grantMembership(root, { principalId: 'carol', committeeId: seed.committeeId }).payload.membershipId;
  const carolM2 = c.commands.grantMembership(root, { principalId: 'carol', committeeId: committee2 }).payload.membershipId;

  const issue = ({
    grantee, committeeId, membershipId, sourceIds = [], actions = KNOWLEDGE_ACTIONS,
    projectIds = [], delegable = false,
  }) =>
    c.commands.issueMandate(root, {
      granteePrincipalId: grantee, committeeId, membershipId,
      actions, toolIds: [], delegable, maxDelegationDepth: delegable ? 2 : 0,
      resourceScope: {
        resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
        sourceIds, ...(projectIds.length ? { projectIds } : {}),
      },
      constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 3600000).toISOString(),
    });

  // alice：只能读/写 vault-a，且只在委员会1（可委托，用于 MP14 验证「委托不扩权」）
  issue({
    grantee: 'alice', committeeId: seed.committeeId, membershipId: aliceM, sourceIds: ['vault-a'],
    actions: [...KNOWLEDGE_ACTIONS, 'authorization.delegation.create'], delegable: true,
  });
  // bob：只能读 vault-b，只在委员会2
  issue({ grantee: 'bob', committeeId: committee2, membershipId: bobM, sourceIds: ['vault-b'] });
  // carol：两个委员会、两个来源
  issue({ grantee: 'carol', committeeId: seed.committeeId, membershipId: carolM1, sourceIds: ['vault-a', 'vault-b'] });
  issue({ grantee: 'carol', committeeId: committee2, membershipId: carolM2, sourceIds: ['vault-a', 'vault-b'] });

  const alice = await c.authenticator.authenticate({ principalId: 'alice' });
  const bob = await c.authenticator.authenticate({ principalId: 'bob' });
  const carol = await c.authenticator.authenticate({ principalId: 'carol' });

  return {
    c, seed, root, alice, bob, carol, committeeId: seed.committeeId, committee2,
    fake, vaultA, vaultB, aliceM, bobM, clockNow: now,
    advance: (ms) => { clockMs += ms; },
  };
}

// ===========================================================================
// 来源级读取隔离
// ===========================================================================

test('MP1：主体只能读自己授权的来源（alice 读不了 vault-b）', async (t) => {
  const env = await setup(t);
  // vault-a 可读
  const docA = await env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  });
  assert.ok(docA.content.includes('项目A'));

  // vault-b 被拒绝
  await assertDenied(() => env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-b', path: '03-Projects/项目B.md',
  }));
});

test('MP2：列表/搜索/链接结果不混入无权来源', async (t) => {
  const env = await setup(t);
  // alice 在委员会1，只能看 vault-a
  const docs = await env.c.knowledgeSources.listDocuments(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a',
  });
  assert.ok(docs.every((d) => d.sourceId === 'vault-a'));
  await assertDenied(() => env.c.knowledgeSources.listDocuments(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-b',
  }));

  const carolDocs = await env.c.knowledgeSources.listDocuments(env.carol, {
    committeeId: env.committeeId, sourceId: 'vault-b',
  });
  assert.ok(carolDocs.length >= 1, 'carol 有两个来源权限 → 可读 vault-b');
});

// ===========================================================================
// 委员会级隔离
// ===========================================================================

test('MP3：bob 不能访问委员会1 的知识（跨委员会拒绝）', async (t) => {
  const env = await setup(t);
  await assertDenied(() => env.c.knowledgeSources.listDocuments(env.bob, {
    committeeId: env.committeeId, sourceId: 'vault-b',
  }));
});

test('MP4：项目归属不等于授权（bob 在委员会2 但无 vault-b 之外权限）', async (t) => {
  const env = await setup(t);
  // bob 的项目 proj-b 指向 vault-b，但委员会1 里 bob 无成员关系
  await assertDenied(() => env.c.knowledgeSources.getDocument(env.bob, {
    committeeId: env.committeeId, sourceId: 'vault-b', path: '03-Projects/项目B.md',
  }));
});

// ===========================================================================
// 写入隔离
// ===========================================================================

test('MP5：bob 不能写入 alice 的草稿区（来源只读 + 来源作用域）', async (t) => {
  const env = await setup(t);
  await assertDenied(() => env.c.knowledgeSources.createDocument(env.bob, {
    committeeId: env.committee2, sourceId: 'vault-b',
    path: '98-Agent-Drafts/bob.md', content: '# bob',
  }), ['KNOWLEDGE_SOURCE_WRITE_DENIED', 'AUTH_POLICY_DENIED']);

  // alice 在自己的 vault-a 草稿区可以写
  const r = await env.c.knowledgeSources.createDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a',
    path: '98-Agent-Drafts/alice.md', content: '# alice',
  });
  assert.equal(r.verified, true);
});

test('MP6：跨来源写入被拒（alice 不能写 vault-b 草稿区）', async (t) => {
  const env = await setup(t);
  await assertDenied(() => env.c.knowledgeSources.createDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-b',
    path: '98-Agent-Drafts/x.md', content: 'x',
  }), ['AUTH_POLICY_DENIED', 'KNOWLEDGE_SOURCE_WRITE_DENIED']);
});

// ===========================================================================
// 撤销与过期立即生效
// ===========================================================================

test('MP7：撤销 Mandate 后立即失去来源访问', async (t) => {
  const env = await setup(t);
  const ok = await env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  });
  assert.ok(ok);

  const mandates = env.c.__internal.store.readSnapshot().mandates
    .filter((m) => m.grantee_principal_id === 'alice' && m.status === 'active');
  for (const m of mandates) {
    env.c.commands.revokeMandate(env.root, { mandateId: m.mandate_id, reason: 'test revoke' });
  }

  await assertDenied(() => env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  }));
});

test('MP8：撤销成员关系后立即失去访问', async (t) => {
  const env = await setup(t);
  env.c.commands.revokeMembership(env.root, { membershipId: env.aliceM, reason: 'left' });
  await assertDenied(() => env.c.knowledgeSources.listDocuments(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a',
  }));
});

test('MP9：Mandate 过期后失去访问', async (t) => {
  const env = await setup(t);
  const ok = await env.c.knowledgeSources.listDocuments(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a',
  });
  assert.ok(ok.length >= 1);
  env.advance(4 * 3600 * 1000); // 超过 1 小时有效期
  // 重新签发上下文（ActorContext 有自己的有效期），
  // 这样失败原因就只剩「Mandate 过期」，测试才有区分力。
  const freshAlice = await env.c.authenticator.authenticate({ principalId: 'alice' });
  await assertDenied(() => env.c.knowledgeSources.listDocuments(freshAlice, {
    committeeId: env.committeeId, sourceId: 'vault-a',
  }));
});

// ===========================================================================
// 图谱与统计不泄漏
// ===========================================================================

test('MP10：图谱只含当前主体的可见来源，统计不泄漏全库数量', async (t) => {
  const env = await setup(t);
  const aliceOverview = await env.c.knowledgeGraph.overview(env.alice, { committeeId: env.committeeId });
  assert.equal(aliceOverview.sourceCount, 1, 'alice 只应看到 vault-a');
  const carolOverview = await env.c.knowledgeGraph.overview(env.carol, { committeeId: env.committeeId });
  assert.equal(carolOverview.sourceCount, 2, 'carol 应看到两个来源');
  assert.ok(carolOverview.nodeCount >= aliceOverview.nodeCount);

  const aliceOrphans = await env.c.knowledgeGraph.orphans(env.alice, { committeeId: env.committeeId });
  assert.ok(aliceOrphans.every((n) => n.sourceId === 'vault-a'));
});

// ===========================================================================
// WorkPackage 隔离
// ===========================================================================

test('MP11：WorkPackage 上下文不能混入无权来源', async (t) => {
  const env = await setup(t);
  const work = env.c.workPackages.create(env.alice, {
    committeeId: env.committeeId, projectId: 'proj-a', title: 'alice 的工作',
    allowedSourceIds: ['vault-a'],
  });
  // 合法来源
  const m = env.c.workPackages.setContext(env.alice, {
    committeeId: env.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-a', relativePath: '03-Projects/项目A.md', contentHash: 'h' }],
  });
  assert.ok(m.manifestHash);

  // 非法来源（vault-b 不在 allowedSourceIds）
  assert.throws(() => env.c.workPackages.setContext(env.alice, {
    committeeId: env.committeeId, workId: work.workId,
    sources: [{ sourceId: 'vault-b', relativePath: '03-Projects/项目B.md', contentHash: 'h' }],
  }), (e) => e.code === 'WORK_INVALID_INPUT');
});

test('MP12：bob 不能读取 alice 所在委员会的 WorkPackage', async (t) => {
  const env = await setup(t);
  const work = env.c.workPackages.create(env.alice, {
    committeeId: env.committeeId, projectId: 'proj-a', title: 'alice 的工作',
    allowedSourceIds: ['vault-a'],
  });
  assert.throws(() => env.c.workPackages.get(env.bob, {
    committeeId: env.committeeId, workId: work.workId,
  }), (e) => e.code === 'AUTH_POLICY_DENIED');
  // carol 属于委员会1 且有读权限 → 可以读
  const got = env.c.workPackages.get(env.carol, { committeeId: env.committeeId, workId: work.workId });
  assert.equal(got.workId, work.workId);
});

// ===========================================================================
// 角色名称不自动赋权
// ===========================================================================

test('MP13：有职务但没有 Mandate 依旧不能访问', async (t) => {
  const env = await setup(t);
  // 给 alice 一个「主席」职务（在委员会1）
  const roleId = env.c.commands.defineRole(env.root, {
    committeeId: env.committeeId, name: '知识管理员', scope: 'leadership',
  }).payload.roleDefinitionId;
  // alice 的 membership
  env.c.commands.assignRole(env.root, {
    membershipId: env.aliceM, roleDefinitionId: roleId, assignedBy: 'test-root',
  });

  // 换一个没有 Mandate 的主体 dave，但有职务
  env.c.commands.registerPrincipal(env.root, { principalId: 'dave', kind: 'agent', displayName: 'Dave' });
  const daveM = env.c.commands.grantMembership(env.root, {
    principalId: 'dave', committeeId: env.committeeId,
  }).payload.membershipId;
  env.c.commands.assignRole(env.root, {
    membershipId: daveM, roleDefinitionId: roleId, assignedBy: 'test-root',
  });
  const dave = await env.c.authenticator.authenticate({ principalId: 'dave' });

  await assertDenied(() => env.c.knowledgeSources.listDocuments(dave, {
    committeeId: env.committeeId, sourceId: 'vault-a',
  }));
});

// ===========================================================================
// 委托不扩权
// ===========================================================================

test('MP14：委派的子授权不能扩大 sourceIds 范围', async (t) => {
  const env = await setup(t);
  const aliceMandates = env.c.__internal.store.readSnapshot().mandates
    .filter((m) => m.grantee_principal_id === 'alice' && m.status === 'active');
  const parentId = aliceMandates[0].mandate_id;

  // alice（parent 只有 vault-a）委托给 dave，但 children 声明 vault-a + vault-b → 应被拒绝
  env.c.commands.registerPrincipal(env.root, { principalId: 'dave', kind: 'agent', displayName: 'Dave' });
  const daveM = env.c.commands.grantMembership(env.root, {
    principalId: 'dave', committeeId: env.committeeId,
  }).payload.membershipId;
  const now = Date.now();
  assert.throws(() => env.c.commands.createDelegation(env.alice, {
    sourceMandateId: parentId,
    delegateePrincipalId: 'dave',
    child: {
      membershipId: daveM,
      actions: ['knowledge.document.read'],
      toolIds: [],
      resourceScope: {
        resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
        sourceIds: ['vault-a', 'vault-b'],
      },
      constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
      validFrom: new Date(now).toISOString(),
      expiresAt: new Date(now + 600000).toISOString(),
      delegable: false,
      maxDelegationDepth: 0,
    },
  }), (e) => String(e.code).includes('SCOPE_EXPANDED'));
});


test('MP15：委派限定在父授权来源内可以成功（且子授权只能更窄）', async (t) => {
  const env = await setup(t);
  const parentId = env.c.__internal.store.readSnapshot().mandates
    .find((m) => m.grantee_principal_id === 'alice' && m.status === 'active').mandate_id;
  env.c.commands.registerPrincipal(env.root, { principalId: 'dave', kind: 'agent', displayName: 'Dave' });
  const daveM = env.c.commands.grantMembership(env.root, {
    principalId: 'dave', committeeId: env.committeeId,
  }).payload.membershipId;
  const now = Date.now();
  const r = env.c.commands.createDelegation(env.alice, {
    sourceMandateId: parentId,
    delegateePrincipalId: 'dave',
    child: {
      membershipId: daveM,
      actions: ['knowledge.document.read'],
      toolIds: [],
      resourceScope: {
        resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
        sourceIds: ['vault-a'],
      },
      constraints: { maxRisk: 'low', maxInvocationMs: 10000, maxOutputBytes: 1048576, networkAllowed: false },
      // 必须落在父授权的有效期内：validFrom 不得早于父授权（DELEGATION_TIME_EXPANDED）
      validFrom: new Date(env.clockNow).toISOString(),
      expiresAt: new Date(env.clockNow + 600000).toISOString(),
      delegable: false,
      maxDelegationDepth: 0,
    },
  });
  assert.ok(r.childMandate.payload.mandateId);
  const dave = await env.c.authenticator.authenticate({ principalId: 'dave' });
  const doc = await env.c.knowledgeSources.getDocument(dave, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  });
  assert.ok(doc.content.includes('项目A'));
  // 子授权不含 vault-b，而父授权也没有 → 仍然拒绝
  await assertDenied(() => env.c.knowledgeSources.getDocument(dave, {
    committeeId: env.committeeId, sourceId: 'vault-b', path: '03-Projects/项目B.md',
  }));
});

// ===========================================================================
// POC-11.1：显式 Source Scope 强制（旧 Mandate 不再自动继承知识访问）
// ===========================================================================

test('MP16：没有 sourceIds 的旧 Mandate 不能读知识来源（即使 action 覆盖）', async (t) => {
  const env = await setup(t);
  // 给 eve 一个「通用」知识 Mandate：action 有、sourceIds 为空（旧语义下等于不限）
  env.c.commands.registerPrincipal(env.root, { principalId: 'eve', kind: 'agent', displayName: 'Eve' });
  const eveM = env.c.commands.grantMembership(env.root, {
    principalId: 'eve', committeeId: env.committeeId,
  }).payload.membershipId;
  env.c.commands.issueMandate(env.root, {
    granteePrincipalId: 'eve', committeeId: env.committeeId, membershipId: eveM,
    actions: ['knowledge.source.read', 'knowledge.document.read', 'knowledge.document.create'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(env.clockNow).toISOString(),
    expiresAt: new Date(env.clockNow + 3600000).toISOString(),
  });
  const eve = await env.c.authenticator.authenticate({ principalId: 'eve' });

  // 读任何来源都拒绝
  await assertDenied(() => env.c.knowledgeSources.listDocuments(eve, {
    committeeId: env.committeeId, sourceId: 'vault-a',
  }));
  await assertDenied(() => env.c.knowledgeSources.getDocument(eve, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  }));
  await assertDenied(() => env.c.knowledgeSources.createDocument(eve, {
    committeeId: env.committeeId, sourceId: 'vault-a',
    path: '98-Agent-Drafts/eve.md', content: 'x',
  }));
  // 图谱也不可用（不能因为 action 有就建图）
  await assertDenied(() => env.c.knowledgeGraph.overview(eve, { committeeId: env.committeeId }));
  // listSources 也被拒绝（没有显式来源授权就看不到任何来源；不泄露注册表）
  await assertDenied(() => env.c.knowledgeSources.listSources(eve, { committeeId: env.committeeId }));
});

test('MP17：listSources 只返回显式授权来源', async (t) => {
  const env = await setup(t);
  const list = env.c.knowledgeSources.listSources(env.alice, { committeeId: env.committeeId });
  assert.deepEqual(list.map((s) => s.sourceId), ['vault-a']);
  const listCarol = env.c.knowledgeSources.listSources(env.carol, { committeeId: env.committeeId });
  assert.deepEqual(listCarol.map((s) => s.sourceId).sort(), ['vault-a', 'vault-b']);
});

test('MP18：WorkPackage 不能登记超出 Mandate 来源范围的 allowedSourceIds', async (t) => {
  const env = await setup(t);
  // alice 只有 vault-a → 工单声明 vault-b 应被拒
  assert.throws(() => env.c.workPackages.create(env.alice, {
    committeeId: env.committeeId, projectId: 'proj-a', title: 'x',
    allowedSourceIds: ['vault-a', 'vault-b'],
  }));
  // 只声明 vault-a 可以
  const w = env.c.workPackages.create(env.alice, {
    committeeId: env.committeeId, projectId: 'proj-a', title: 'ok',
    allowedSourceIds: ['vault-a'],
  });
  assert.equal(w.status, 'draft');
});

test('MP19：主管来源作用域为空的权限不能通过「项目范围」替代', async (t) => {
  const env = await setup(t);
  env.c.commands.registerPrincipal(env.root, { principalId: 'frank', kind: 'agent', displayName: 'Frank' });
  const frankM = env.c.commands.grantMembership(env.root, {
    principalId: 'frank', committeeId: env.committeeId,
  }).payload.membershipId;
  env.c.commands.issueMandate(env.root, {
    granteePrincipalId: 'frank', committeeId: env.committeeId, membershipId: frankM,
    actions: ['knowledge.document.read'],
    toolIds: [],
    // 只有 projectIds，没有 sourceIds
    resourceScope: {
      resourceTypes: ['committee'], resourceIds: [], dataDomains: [],
      projectIds: ['proj-a'],
    },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(env.clockNow).toISOString(),
    expiresAt: new Date(env.clockNow + 3600000).toISOString(),
  });
  const frank = await env.c.authenticator.authenticate({ principalId: 'frank' });
  await assertDenied(() => env.c.knowledgeSources.getDocument(frank, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  }));
});

// ===========================================================================
// POC-11.2：多 Mandate 组合 / 元数据泄漏 / 缓存不跨主体
// ===========================================================================

test('MP20：多个 Mandate 的来源并集生效，但不会扩大到未授权来源', async (t) => {
  const env = await setup(t);
  // 给 alice 追加一条只覆盖 vault-b 的 Mandate
  env.c.commands.issueMandate(env.root, {
    granteePrincipalId: 'alice', committeeId: env.committeeId, membershipId: env.aliceM,
    actions: ['knowledge.document.read'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [], sourceIds: ['vault-b'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(env.clockNow).toISOString(),
    expiresAt: new Date(env.clockNow + 3600000).toISOString(),
  });
  const a = await env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  });
  const b = await env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-b', path: '03-Projects/项目B.md',
  });
  assert.ok(a.content.includes('项目A'));
  assert.ok(b.content.includes('项目B'));
  // 未声明来源仍然拒绝
  await assertDenied(() => env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-c', path: 'x.md',
  }));
});

test('MP21：listVaults 只返回被授权来源对应的 Vault（不泄漏其他 Vault 名）', async (t) => {
  const env = await setup(t);
  const vaults = await env.c.knowledgeSources.listVaults(env.alice, { committeeId: env.committeeId });
  assert.deepEqual(vaults.vaults.map((v) => v.name ?? v.vaultName ?? v), ['Vault A']);
  const carolVaults = await env.c.knowledgeSources.listVaults(env.carol, { committeeId: env.committeeId });
  assert.deepEqual(carolVaults.vaults.map((v) => v.name ?? v.vaultName ?? v).sort(), ['Vault A', 'Vault B']);
});

test('MP22：项目列表与项目搜索不泄漏未授权来源', async (t) => {
  const env = await setup(t);
  // alice 只能看到 proj-a；proj-b 属于未授权来源
  const projects = env.c.knowledgeSources.listProjects(env.alice, { committeeId: env.committeeId });
  assert.deepEqual(projects.map((p) => p.projectId), ['proj-a']);
  await assertDenied(() => env.c.knowledgeSources.getProject(env.alice, {
    committeeId: env.committeeId, projectId: 'proj-b',
  }));
  const search = await env.c.knowledgeSources.searchProjectDocuments(env.alice, {
    committeeId: env.committeeId, projectId: 'proj-a', query: '项目',
  });
  assert.equal(search.perSource.length, 1);
  assert.equal(search.perSource[0].sourceId, 'vault-a');
});

test('MP23：缓存不跨主体复用授权结果（alice 读过后 bob 仍被拒）', async (t) => {
  const env = await setup(t);
  await env.c.knowledgeSources.getDocument(env.alice, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  });
  await assertDenied(() => env.c.knowledgeSources.getDocument(env.bob, {
    committeeId: env.committeeId, sourceId: 'vault-a', path: '03-Projects/项目A.md',
  }));
});

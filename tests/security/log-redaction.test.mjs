// 日志与输出脱敏测试（POC-11.2）。
//
// 断言：知识/WP/Profile 的对外对象与错误信息不包含宿主绝对路径、正文、
// 凭据或环境秘密。注意：这只证明「日志已脱敏」，不代表「数据库已加密」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { exportProfile } from '../../src/knowledge/profile/portable-profile.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-redact-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

async function setup(t) {
  const dir = tmp(t);
  const vault = createFakeVault({
    name: 'Redaction Vault',
    files: { 'notes/secret-note.md': '# 标题\n正文内容-不要出现在日志' },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const c = openCommittee({
    file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false,
    obsidianCli: { runner: fake.createRunner() },
    knowledgeSources: {
      sources: [{
        sourceId: 'redact-src', vaultName: 'Redaction Vault', displayName: '合成库',
        accessMode: 'read_only', capabilities: { read: true, search: true, backlinks: true },
      }],
      projects: [{ projectId: 'redact-proj', displayName: '合成项目', primarySourceId: 'redact-src' }],
    },
  });
  t.after(() => { try { c.close(); } catch { /* ignore */ } });
  const seed = c.bootstrap.seedSyntheticOrganization();
  const root = await c.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const now = Date.now();
  const mem = c.__internal.store.readSnapshot().memberships.find(
    (m) => m.principal_id === seed.rootPrincipal && m.status === 'active',
  );
  c.commands.issueMandate(root, {
    granteePrincipalId: seed.rootPrincipal, committeeId: seed.committeeId, membershipId: mem.membership_id,
    actions: ['knowledge.source.read', 'knowledge.document.read', 'knowledge.work.read', 'knowledge.work.create', 'knowledge.work.manage'],
    toolIds: [],
    resourceScope: { resourceTypes: ['committee'], resourceIds: [], dataDomains: [], sourceIds: ['redact-src'] },
    constraints: { maxRisk: 'medium', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false },
    validFrom: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
  });
  return { c, root, dir, committeeId: seed.committeeId, vault };
}

function assertNoHostPath(text, hostDir) {
  const json = JSON.stringify(text);
  assert.ok(!json.includes(hostDir.replace(/\\/g, '\\\\')), `不应包含宿主目录：${hostDir}`);
  assert.ok(!/C:\\\\committee/i.test(json), '不应包含仓库绝对路径');
  assert.ok(!/(api[_-]?key|token|cookie|password)/i.test(json), '不应包含凭据字段');
}

test('LR1：来源状态 / Vault 列表不含宿主路径', async (t) => {
  const env = await setup(t);
  const status = await env.c.knowledgeSources.getSourceStatus(env.root, {
    committeeId: env.committeeId, sourceId: 'redact-src',
  });
  assertNoHostPath(status, env.dir);
  const vaults = await env.c.knowledgeSources.listVaults(env.root, { committeeId: env.committeeId });
  assertNoHostPath(vaults, env.dir);
  assert.ok(!('hostPath' in JSON.parse(JSON.stringify(vaults)).vaults[0]));
});

test('LR2：读取文档返回正文（授权内），但错误信息不含宿主路径', async (t) => {
  const env = await setup(t);
  const doc = await env.c.knowledgeSources.getDocument(env.root, {
    committeeId: env.committeeId, sourceId: 'redact-src', path: 'notes/secret-note.md',
  });
  assert.ok(doc.content.includes('正文内容'));
  // 错误路径：不存在的文档
  try {
    await env.c.knowledgeSources.getDocument(env.root, {
      committeeId: env.committeeId, sourceId: 'redact-src', path: 'notes/missing.md',
    });
    assert.fail('应当失败');
  } catch (error) {
    assertNoHostPath({ code: error.code, message: error.message, details: error.details }, env.dir);
  }
});

test('LR3：WorkPackage Context Manifest 只存引用与 Hash，不存正文', async (t) => {
  const env = await setup(t);
  const work = env.c.workPackages.create(env.root, {
    committeeId: env.committeeId, projectId: 'redact-proj', title: '脱敏测试',
    allowedSourceIds: ['redact-src'],
  });
  const doc = await env.c.knowledgeSources.getDocument(env.root, {
    committeeId: env.committeeId, sourceId: 'redact-src', path: 'notes/secret-note.md',
  });
  env.c.workPackages.setContext(env.root, {
    committeeId: env.committeeId, workId: work.workId,
    sources: [{ sourceId: 'redact-src', relativePath: doc.path, contentHash: doc.contentHash, title: doc.title }],
  });
  const manifest = env.c.workPackages.getContext(env.root, {
    committeeId: env.committeeId, workId: work.workId,
  });
  assert.ok(manifest);
  const json = JSON.stringify(manifest);
  assert.ok(!json.includes('正文内容'), 'Manifest 不得记录正文');
  assertNoHostPath(manifest, env.dir);
});

test('LR4：Portable Profile 导出不含宿主路径与凭据', async (t) => {
  const env = await setup(t);
  const profile = exportProfile({
    sources: env.c.knowledgeSources.listSources(env.root, { committeeId: env.committeeId }),
    projects: env.c.knowledgeSources.listProjects(env.root, { committeeId: env.committeeId }),
  });
  assertNoHostPath(profile, env.dir);
  assert.ok(!JSON.stringify(profile).includes('secret-note.md'));
});

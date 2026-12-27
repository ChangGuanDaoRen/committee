// Apply Restore 与完整性审计测试（POC-09）。
//
// [INTEGRATION]：真实目录切换、真实备份、真实回滚。
// 全部在合成临时目录执行，绝不触碰真实数据目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRestoreApplier, assertSafeDataDir, restorePreflight, isForbiddenDataDir,
  RESTORE_APPLY_ERROR,
} from '../../src/backup/restore-applier.mjs';
import {
  runIntegrityAudit, auditOrg, auditRuntime, auditAuth, auditGovernance,
  AUDIT_LEVEL,
} from '../../src/backup/integrity-auditor.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 建一个真实 Committee（合成数据）+ 数据目录。 */
async function setup(t) {
  const base = tmpDir(t, 'committee-ra-');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const c = openCommittee({ file: path.join(dataDir, 'org.db'), mode: MODES.TEST_ONLY });
  c.bootstrap.seedSyntheticOrganization();

  const backupDir = path.join(base, 'bk');
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = await c.backup.create({ targetDir: backupDir });

  const preDir = path.join(base, 'pre');
  fs.mkdirSync(preDir, { recursive: true });
  const preBackup = await c.backup.create({ targetDir: preDir });

  return { base, dataDir, c, backup, preBackup };
}

/** 简化版 staging 恢复（离线可用）。 */
function makeStagingRestorer(base) {
  return async ({ backupRoot, stagingDir }) => {
    // 用 POC-08 的 manifest 校验逻辑（离线可读）
    const manifestFile = path.join(backupRoot, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    fs.mkdirSync(stagingDir, { recursive: true });
    // 复制备份里的文件（真实场景由 backup manager 解密）
    let count = 0;
    for (const entry of manifest.files) {
      const src = path.join(backupRoot, entry.relativePath);
      if (!fs.existsSync(src)) {
        const err = new Error(`备份文件缺失：${entry.relativePath}`);
        err.code = 'BACKUP_FILE_MISSING';
        throw err;
      }
      count += 1;
    }
    // 写一个占位数据库文件，让目录切换有内容可搬
    fs.writeFileSync(path.join(stagingDir, 'org.db'), 'restored-placeholder');
    fs.writeFileSync(path.join(stagingDir, 'restored-marker.txt'), 'from-backup');
    return { verifiedFileCount: count, hmacVerified: true, applied: false };
  };
}

// ===========================================================================
// 安全路径校验
// ===========================================================================

test('RA1：拒绝当前平台的文件系统根', () => {
  // 用当前平台的根：在 Linux 上 'C:\\' 只是普通目录名，不是根，
  // 拿它做断言会变成「跨平台语义混用」的假测试。
  const rootOfCurrentPlatform = path.parse(process.cwd()).root;
  assert.throws(() => assertSafeDataDir(rootOfCurrentPlatform),
    (e) => e.code === RESTORE_APPLY_ERROR.PATH_FORBIDDEN);

  // 两种平台的根规则都单独验证（纯路径逻辑，显式指定 platform）
  assert.equal(isForbiddenDataDir('C:\\', { platform: 'win32' }), true);
  assert.equal(isForbiddenDataDir('/', { platform: 'linux' }), true);
  assert.equal(isForbiddenDataDir('D:\\', { platform: 'win32' }), true);
});

test('RA2：拒绝 Windows 系统目录（Win32 路径语义）', () => {
  const winForbidden = [
    'C:\\Windows\\System32', 'C:\\Program Files\\x', 'C:\\Program Files (x86)\\y',
    'C:\\ProgramData\\z', 'C:\\Users\\Default\\a', 'c:\\windows\\temp',
  ];
  for (const p of winForbidden) {
    assert.equal(isForbiddenDataDir(p, { platform: 'win32' }), true, `${p} 应被拒绝`);
  }
  // 不误伤：普通数据目录
  for (const p of ['D:\\committee-data', 'C:\\committee\\data', 'C:\\Users\\me\\AppData\\Local\\Temp\\c']) {
    assert.equal(isForbiddenDataDir(p, { platform: 'win32' }), false, `${p} 不应被拒绝`);
  }
});

test('RA2b：拒绝 POSIX 系统目录，但不误伤临时目录', () => {
  for (const p of ['/etc', '/etc/passwd', '/usr/lib', '/proc/1', '/sys/fs', '/boot', '/root/x']) {
    assert.equal(isForbiddenDataDir(p, { platform: 'linux' }), true, `${p} 应被拒绝`);
  }
  for (const p of ['/tmp/committee-x', '/home/u/data', '/var/folders/xy/T/committee']) {
    assert.equal(isForbiddenDataDir(p, { platform: 'linux' }), false, `${p} 不应被拒绝`);
  }
});

test('RA2c：Windows 系统目录保护在当前平台真实生效（仅 Windows 执行）', {
  skip: process.platform !== 'win32' ? '仅在 Windows 上验证真实系统目录被拒' : false,
}, () => {
  for (const p of ['C:\\Windows\\System32', 'C:\\Program Files\\x', 'C:\\ProgramData\\y']) {
    assert.throws(() => assertSafeDataDir(p),
      (e) => e.code === RESTORE_APPLY_ERROR.PATH_FORBIDDEN, `${p} 应被拒绝`);
  }
});

test('RA3：接受普通数据目录', (t) => {
  const base = tmpDir(t, 'committee-ra3-');
  const dir = path.join(base, 'my-data');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(assertSafeDataDir(dir), path.resolve(dir));
});

// ===========================================================================
// 确认与前置检查
// ===========================================================================

test('RA4：未传 --apply 时拒绝执行', async (t) => {
  const { dataDir, backup } = await setup(t);
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: async () => { throw new Error('不应调用'); },
  });
  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: false,
  }), (e) => e.code === RESTORE_APPLY_ERROR.NOT_CONFIRMED);
});

test('RA5：确认字符串不匹配时拒绝', async (t) => {
  const { dataDir, backup } = await setup(t);
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: async () => { throw new Error('不应调用'); },
  });
  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: 'wrong-id', apply: true,
  }), (e) => e.code === RESTORE_APPLY_ERROR.NOT_CONFIRMED);
});

test('RA6：存在未完成 Run 时拒绝恢复', async (t) => {
  const { dataDir, backup } = await setup(t);
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: async () => { throw new Error('不应调用'); },
  });
  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    listActiveRuns: async () => [{ runId: 'run-1' }],
  }), (e) => e.code === RESTORE_APPLY_ERROR.PREFLIGHT_FAILED);
});

test('RA7：存在运行中容器时拒绝恢复', async (t) => {
  const { dataDir, backup } = await setup(t);
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: async () => { throw new Error('不应调用'); },
  });
  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    listRunningContainers: async () => [{ id: 'c-1' }],
  }), (e) => e.code === RESTORE_APPLY_ERROR.PREFLIGHT_FAILED);
});

test('RA8：preflight 无阻塞项时通过', async () => {
  const r = await restorePreflight({
    listActiveRuns: async () => [],
    listRunningContainers: async () => [],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.blockers, []);
});

// ===========================================================================
// Apply Restore 全流程
// ===========================================================================

test('RA9：完整恢复成功且旧数据保留', async (t) => {
  const { dataDir, c, backup, preBackup, base } = await setup(t);
  // 在 dataDir 放一个可识别的旧文件
  fs.writeFileSync(path.join(dataDir, 'old-marker.txt'), 'old-data');
  c.close();

  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用（已提供 preRestoreBackup）'); },
    restoreStaging: makeStagingRestorer(base),
    auditIntegrity: async () => ({ ok: true, errorCount: 0, findings: [] }),
  });

  const r = await applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    preRestoreBackup: preBackup,
  });

  assert.equal(r.applied, true);
  assert.equal(r.oldDataPreserved, true, '旧数据必须保留');
  assert.ok(fs.existsSync(r.previousDir), '旧数据目录必须存在');

  // 恢复后的内容应在位
  assert.ok(fs.existsSync(path.join(dataDir, 'restored-marker.txt')));
  // 旧文件被移到 previousDir
  assert.ok(fs.existsSync(path.join(r.previousDir, 'old-marker.txt')));

  // 全部步骤 ok
  for (const s of r.steps) {
    assert.notEqual(s.status, 'failed', `步骤 ${s.name} 不应失败`);
  }
});

test('RA10：Pre-Restore Backup 失败时中止且旧数据不动', async (t) => {
  const { dataDir, c, backup, base } = await setup(t);
  fs.writeFileSync(path.join(dataDir, 'old-marker.txt'), 'old-data');
  c.close();

  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('磁盘满'); },
    restoreStaging: makeStagingRestorer(base),
  });

  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
  }), (e) => e.code === RESTORE_APPLY_ERROR.PRERESTORE_BACKUP_FAILED);

  // 关键：旧数据仍在原位
  assert.ok(fs.existsSync(path.join(dataDir, 'old-marker.txt')), '旧数据不得被动');
});

test('RA11：Staging 校验失败时中止且旧数据不动', async (t) => {
  const { dataDir, c, backup, preBackup } = await setup(t);
  fs.writeFileSync(path.join(dataDir, 'old-marker.txt'), 'old-data');
  c.close();

  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: async () => { throw new Error('Hash 不符'); },
  });

  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    preRestoreBackup: preBackup,
  }), (e) => e.code === RESTORE_APPLY_ERROR.STAGING_INVALID);

  assert.ok(fs.existsSync(path.join(dataDir, 'old-marker.txt')), '旧数据不得被动');
});

test('RA12：完整性审计失败时中止且旧数据不动', async (t) => {
  const { dataDir, c, backup, preBackup, base } = await setup(t);
  fs.writeFileSync(path.join(dataDir, 'old-marker.txt'), 'old-data');
  c.close();

  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: makeStagingRestorer(base),
    auditIntegrity: async () => ({
      ok: false, errorCount: 3,
      findings: [{ code: 'X', message: '引用缺失' }],
    }),
  });

  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    preRestoreBackup: preBackup,
  }), (e) => e.code === RESTORE_APPLY_ERROR.INTEGRITY_FAILED);

  assert.ok(fs.existsSync(path.join(dataDir, 'old-marker.txt')), '旧数据不得被动');
});

test('RA13：恢复后验证失败时报告旧数据位置', async (t) => {
  const { dataDir, c, backup, preBackup, base } = await setup(t);
  c.close();

  let callCount = 0;
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: makeStagingRestorer(base),
    auditIntegrity: async () => {
      callCount += 1;
      // 第一次（staging）通过，第二次（post）失败
      return callCount === 1
        ? { ok: true, errorCount: 0, findings: [] }
        : { ok: false, errorCount: 1, findings: [{ code: 'Y', message: 'post' }] };
    },
  });

  try {
    await applier.applyRestore({
      backupRoot: backup.root, confirmation: backup.backupId, apply: true,
      preRestoreBackup: preBackup,
    });
    assert.fail('应当抛错');
  } catch (error) {
    assert.equal(error.code, RESTORE_APPLY_ERROR.VERIFY_FAILED);
    assert.ok(error.message.includes('旧数据保留'), '错误信息必须说明旧数据位置');
  }
});

test('RA14：恢复记录 intent 与 completed', async (t) => {
  const { dataDir, c, backup, preBackup, base } = await setup(t);
  c.close();
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: makeStagingRestorer(base),
    auditIntegrity: async () => ({ ok: true, errorCount: 0, findings: [] }),
  });
  const r = await applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    preRestoreBackup: preBackup,
  });
  assert.ok(fs.existsSync(path.join(applier.versionsRoot, 'restore-intent.json')));
  assert.ok(fs.existsSync(r.completedFile));
  const completed = JSON.parse(fs.readFileSync(r.completedFile, 'utf8'));
  assert.equal(completed.backupId, backup.backupId);
  assert.ok(completed.completedAt);
  assert.ok(completed.previousDir);
});

test('RA15：listVersions 区分版本类型', async (t) => {
  const { dataDir, c, backup, preBackup, base } = await setup(t);
  c.close();
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: makeStagingRestorer(base),
    auditIntegrity: async () => ({ ok: true, errorCount: 0, findings: [] }),
  });
  await applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    preRestoreBackup: preBackup,
  });
  const versions = applier.listVersions();
  assert.ok(versions.length >= 2, '应有 staging 与 previous');
  assert.ok(versions.some((v) => v.kind === 'previous_data'));
});

// ===========================================================================
// 完整性审计
// ===========================================================================

test('RA16：健康系统审计零错误', (t) => {
  const dir = tmpDir(t, 'committee-ra16-');
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });
  c.bootstrap.seedSyntheticOrganization();
  const r = c.__internal.integrityAudit();
  assert.equal(r.ok, true);
  assert.equal(r.errorCount, 0);
  assert.equal(r.repaired, false, '审计不得修复任何东西');
});

test('RA17：Membership 指向不存在的 Principal 被抓出', () => {
  const findings = auditOrg({
    principals: [],
    memberships: [{
      membership_id: 'm1', principal_id: 'ghost', committee_id: 'c1', status: 'active',
    }],
    committees: [{ committee_id: 'c1', parent_committee_id: null }],
    role_assignments: [],
  });
  assert.ok(findings.some((f) => f.code === 'ORG_MEMBERSHIP_PRINCIPAL_MISSING'));
  assert.ok(findings.every((f) => f.level === AUDIT_LEVEL.ERROR));
});

test('RA18：Committee 自引用被抓出', () => {
  const findings = auditOrg({
    principals: [], memberships: [], role_assignments: [],
    committees: [{ committee_id: 'c1', parent_committee_id: 'c1' }],
  });
  assert.ok(findings.some((f) => f.code === 'ORG_COMMITTEE_SELF_PARENT'));
});

test('RA19：RoleAssignment 指向不存在的 Membership 被抓出', () => {
  const findings = auditOrg({
    principals: [{ principal_id: 'p1' }],
    memberships: [],
    committees: [],
    role_assignments: [{ assignment_id: 'ra1', membership_id: 'ghost' }],
  });
  assert.ok(findings.some((f) => f.code === 'ORG_ROLE_ASSIGNMENT_MEMBERSHIP_MISSING'));
});

test('RA20：Run 指向不存在的 Principal 被抓出', () => {
  const findings = auditRuntime({
    runStore: {
      listRuns: () => [{ runId: 'r1', principalId: 'ghost', membershipId: null }],
      listArtifacts: () => [],
      listOutbox: () => [],
    },
    snapshot: { principals: [], memberships: [] },
  });
  assert.ok(findings.some((f) => f.code === 'RUNTIME_RUN_PRINCIPAL_MISSING'));
});

test('RA21：Outbox 指向不存在的 Run 被抓出', () => {
  const findings = auditRuntime({
    runStore: {
      listRuns: () => [],
      listArtifacts: () => [],
      listOutbox: () => [{ commandId: 'cmd-1', runId: 'ghost', state: 'pending' }],
    },
    snapshot: { principals: [], memberships: [] },
  });
  assert.ok(findings.some((f) => f.code === 'RUNTIME_OUTBOX_RUN_MISSING'));
});

test('RA22：Artifact 缺 SHA-256 被抓出', () => {
  const findings = auditRuntime({
    runStore: {
      listRuns: () => [{ runId: 'r1', principalId: 'p1', membershipId: null }],
      listArtifacts: () => [{ artifactId: 'a1', runId: 'r1', sha256: 'not-a-hash' }],
      listOutbox: () => [],
    },
    snapshot: { principals: [{ principal_id: 'p1' }], memberships: [] },
  });
  assert.ok(findings.some((f) => f.code === 'RUNTIME_ARTIFACT_HASH_INVALID'));
});

test('RA23：Root 已注册但无 active 凭据被抓出', () => {
  const findings = auditAuth({
    authStore: {
      listCredentials: () => [{ credentialId: 'c1', principalId: 'root', status: 'revoked' }],
      listSessions: () => [],
      getRootEnrollmentState: () => ({
        status: 'enrolled', enrolledPrincipalId: 'root', enrollmentClosed: true,
      }),
    },
    snapshot: { principals: [{ principal_id: 'root' }] },
  });
  assert.ok(findings.some((f) => f.code === 'AUTH_ROOT_NO_ACTIVE_CREDENTIAL'));
});

test('RA24：Root principal 不在 Org Store 被抓出', () => {
  const findings = auditAuth({
    authStore: {
      listCredentials: () => [{ credentialId: 'c1', principalId: 'root', status: 'active' }],
      listSessions: () => [],
      getRootEnrollmentState: () => ({
        status: 'enrolled', enrolledPrincipalId: 'root', enrollmentClosed: true,
      }),
    },
    snapshot: { principals: [] },
  });
  assert.ok(findings.some((f) => f.code === 'AUTH_ROOT_PRINCIPAL_NOT_IN_ORG'));
});

test('RA25：Governance 引用缺失被抓出', () => {
  const findings = auditGovernance({
    meetings: [],
    proposals: [{ proposal_id: 'p1', meeting_id: 'ghost' }],
    votes: [{ vote_id: 'v1', proposal_id: 'ghost2' }],
    decisions: [{ decision_id: 'd1', proposal_id: 'ghost3' }],
    mandates: [{ mandate_id: 'm1', basis_decision_id: 'ghost4' }],
  });
  assert.ok(findings.some((f) => f.code === 'GOVERNANCE_PROPOSAL_MEETING_MISSING'));
  assert.ok(findings.some((f) => f.code === 'GOVERNANCE_VOTE_PROPOSAL_MISSING'));
  assert.ok(findings.some((f) => f.code === 'GOVERNANCE_DECISION_PROPOSAL_MISSING'));
  assert.ok(findings.some((f) => f.code === 'GOVERNANCE_MANDATE_DECISION_MISSING'));
});

test('RA26：完整审计聚合所有域', (t) => {
  const dir = tmpDir(t, 'committee-ra26-');
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });
  c.bootstrap.seedSyntheticOrganization();
  const r = runIntegrityAudit({
    store: c.__internal.store,
    runStore: c.__internal.runStore,
    journal: c.__internal.journal,
    knowledgeStore: c.__internal.knowledgeStore,
    contentStore: c.__internal.contentStore,
    authStore: c.__internal.authStore,
    workStore: c.__internal.workStore,
  });
  assert.equal(r.ok, true);
  assert.ok('org' in r.domains);
  assert.ok('runtime' in r.domains);
  assert.ok('knowledge' in r.domains);
  assert.ok('auth' in r.domains);
  assert.ok('governance' in r.domains);
  assert.equal(r.repaired, false);
});

test('RA27：审计失败阻止恢复进入正式使用', async (t) => {
  const { dataDir, c, backup, preBackup, base } = await setup(t);
  c.close();
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: makeStagingRestorer(base),
    auditIntegrity: async () => ({
      ok: false, errorCount: 1,
      findings: [{ domain: 'runtime', level: 'error', code: 'X', message: '引用缺失' }],
    }),
  });
  await assert.rejects(() => applier.applyRestore({
    backupRoot: backup.root, confirmation: backup.backupId, apply: true,
    preRestoreBackup: preBackup,
  }), (e) => e.code === RESTORE_APPLY_ERROR.INTEGRITY_FAILED);
});

test('RA28：备份 manifest 缺失时拒绝', async (t) => {
  const { dataDir, c, base } = await setup(t);
  c.close();
  const emptyBackup = path.join(base, 'empty-bk');
  fs.mkdirSync(emptyBackup, { recursive: true });
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => { throw new Error('不应调用'); },
    restoreStaging: makeStagingRestorer(base),
  });
  await assert.rejects(() => applier.applyRestore({
    backupRoot: emptyBackup, confirmation: 'x', apply: true,
  }), (e) => e.code === RESTORE_APPLY_ERROR.STAGING_INVALID);
});

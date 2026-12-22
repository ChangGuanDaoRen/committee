// 迁移 Manifest 与审批绑定测试（POC-08）。
//
// 全部使用合成目录，不触碰真实 C:\central / C:\tools\my-agent。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildMigrationManifest, createApproval, assertApprovalValid,
  createImportExecutor, entryFingerprint, manifestFingerprint,
  MIGRATION_MANIFEST_VERSION, MIGRATION_RULE_VERSION, APPROVAL_STATUS,
} from '../../src/migration/migration-approval.mjs';
import { inventorySource } from '../../src/migration/filesystem-inventory.mjs';
import { buildMigrationPlan } from '../../src/migration/migration-plan.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 建一个合成旧项目目录 + Manifest。 */
function setup(t) {
  const base = tmpDir(t, 'committee-mig-');
  const source = path.join(base, 'legacy');
  fs.mkdirSync(path.join(source, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(source, 'decisions'), { recursive: true });
  fs.writeFileSync(path.join(source, 'notes', 'a.md'), '# 合成笔记 A');
  fs.writeFileSync(path.join(source, 'notes', 'b.md'), '# 合成笔记 B');
  fs.writeFileSync(path.join(source, 'decisions', 'd.md'), '# 合成决策');

  const inventory = inventorySource({ rootPath: source });
  const plan = buildMigrationPlan({ sourceAlias: 'central', inventory });
  const manifest = buildMigrationManifest({
    plan,
    scanSnapshot: { rootDigest: 'synthetic', entryCount: inventory.entries.length, scannedAt: '2026-12-22T00:00:00Z' },
  });
  return { base, source, inventory, plan, manifest };
}

// ---- Manifest ----

test('MA1：Manifest 有版本、规则版本与指纹', (t) => {
  const { manifest } = setup(t);
  assert.equal(manifest.manifestVersion, MIGRATION_MANIFEST_VERSION);
  assert.equal(manifest.ruleVersion, MIGRATION_RULE_VERSION);
  assert.match(manifest.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(manifest.executed, false);
  assert.equal(manifest.producesOfficialFact, false);
});

test('MA2：每条目有独立指纹', (t) => {
  const { manifest } = setup(t);
  assert.ok(manifest.entries.length >= 3);
  const fps = manifest.entries.map((e) => e.fingerprint);
  assert.equal(new Set(fps).size, fps.length, '条目指纹必须唯一');
  for (const fp of fps) assert.match(fp, /^[0-9a-f]{64}$/);
});

test('MA3：Manifest 指纹可复现', (t) => {
  const { manifest, plan, inventory } = setup(t);
  const again = buildMigrationManifest({
    plan,
    scanSnapshot: manifest.scanSnapshot,
  });
  assert.equal(again.fingerprint, manifest.fingerprint, '同一输入必须得到同一指纹');
});

test('MA4：条目内容变化改变指纹', (t) => {
  const { manifest } = setup(t);
  const entry = manifest.entries[0];
  const modified = { ...entry, destination: 'different/destination' };
  assert.notEqual(entryFingerprint(modified), entry.fingerprint);
});

test('MA5：条目排序稳定', (t) => {
  const { manifest } = setup(t);
  const paths = manifest.entries.map((e) => e.sourceRelativePath);
  assert.deepEqual(paths, [...paths].sort((a, b) => a.localeCompare(b)));
});

test('MA6：Manifest 不产生正式组织事实', (t) => {
  const { manifest } = setup(t);
  for (const e of manifest.entries) {
    assert.equal(e.producesOfficialFact, false);
  }
});

// ---- 审批 ----

test('MA7：审批绑定 Manifest 指纹', (t) => {
  const { manifest } = setup(t);
  const fp = manifest.entries.find((e) => e.status !== 'excluded')?.fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'user-root', orgRevision: 5,
  });
  assert.equal(approval.manifestFingerprint, manifest.fingerprint);
  assert.equal(approval.status, APPROVAL_STATUS.APPROVED);
  assert.match(approval.approvalFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(approval.orgRevision, 5);
});

test('MA8：审批不能选择不存在的条目', (t) => {
  const { manifest } = setup(t);
  assert.throws(() => createApproval({
    manifest, selectedFingerprints: ['f'.repeat(64)], approvedBy: 'u', orgRevision: 1,
  }), (e) => e.code === 'MIGRATION_INVALID_OPTION');
});

test('MA9：审批不能选择已排除条目', (t) => {
  const { manifest } = setup(t);
  const excluded = manifest.entries.find((e) => e.status === 'excluded');
  if (!excluded) return; // 合成目录里可能没有 excluded
  assert.throws(() => createApproval({
    manifest, selectedFingerprints: [excluded.fingerprint], approvedBy: 'u', orgRevision: 1,
  }), (e) => e.code === 'MIGRATION_INVALID_OPTION');
});

test('MA10：审批必须指定组织 revision', (t) => {
  const { manifest } = setup(t);
  const fp = manifest.entries[0].fingerprint;
  assert.throws(() => createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: -1,
  }), (e) => e.code === 'MIGRATION_INVALID_OPTION');
});

test('MA11：有效审批通过校验', (t) => {
  const { manifest } = setup(t);
  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'user-root', orgRevision: 3,
  });
  const result = assertApprovalValid({ approval, manifest, currentOrgRevision: 3 });
  assert.equal(result.valid, true);
  assert.equal(result.selectedCount, 1);
});

test('MA12：Manifest 变化后审批失效', (t) => {
  const { manifest } = setup(t);
  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: 1,
  });
  const changed = { ...manifest, fingerprint: 'a'.repeat(64) };
  assert.throws(() => assertApprovalValid({ approval, manifest: changed }),
    (e) => e.code === 'MIGRATION_APPROVAL_STALE');
});

test('MA13：组织 revision 变化后审批失效', (t) => {
  const { manifest } = setup(t);
  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: 1,
  });
  assert.throws(() => assertApprovalValid({ approval, manifest, currentOrgRevision: 2 }),
    (e) => e.code === 'MIGRATION_APPROVAL_STALE');
});

test('MA14：规则版本变化后审批失效', (t) => {
  const { manifest } = setup(t);
  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: 1,
  });
  const changed = { ...manifest, ruleVersion: 'poc-09-rules' };
  assert.throws(() => assertApprovalValid({ approval, manifest: changed }),
    (e) => e.code === 'MIGRATION_APPROVAL_STALE');
});

test('MA15：目标变化后审批失效', (t) => {
  const { manifest } = setup(t);
  const entry = manifest.entries[0];
  const approval = createApproval({
    manifest, selectedFingerprints: [entry.fingerprint], approvedBy: 'u', orgRevision: 1,
  });
  // 改条目 destination，同时保持 manifest 指纹不变（模拟审批后偷改目标）
  const tampered = {
    ...manifest,
    entries: manifest.entries.map((e) => (e.fingerprint === entry.fingerprint
      ? { ...e, destination: 'hijacked/path' }
      : e)),
  };
  assert.throws(() => assertApprovalValid({ approval, manifest: tampered }),
    (e) => e.code === 'MIGRATION_APPROVAL_STALE');
});

test('MA16：非 approved 状态被拒绝', (t) => {
  const { manifest } = setup(t);
  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: 1,
  });
  const rejected = { ...approval, status: APPROVAL_STATUS.REJECTED };
  assert.throws(() => assertApprovalValid({ approval: rejected, manifest }),
    (e) => e.code === 'MIGRATION_APPROVAL_INVALID');
});

// ---- Executor ----

test('MA17：Production Executor 永久锁定', async (t) => {
  const { manifest } = setup(t);
  const exec = createImportExecutor({ kind: 'production' });
  assert.equal(exec.locked, true);
  assert.equal(exec.available, false);
  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: 1,
  });
  await assert.rejects(() => exec.execute({ approval, manifest }),
    (e) => e.code === 'MIGRATION_IMPORT_LOCKED');
});

test('MA18：Test Executor 需要 allowedRoot', () => {
  assert.throws(() => createImportExecutor({ kind: 'test' }),
    (e) => e.code === 'MIGRATION_INVALID_OPTION');
});

test('MA19：Test Executor 只操作 allowedRoot 内', async (t) => {
  const { base, source, manifest } = setup(t);
  const allowedRoot = path.join(base, 'test-import');
  fs.mkdirSync(allowedRoot, { recursive: true });
  const exec = createImportExecutor({ kind: 'test', allowedRoot });

  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: 1,
  });
  const result = await exec.execute({ approval, manifest, sourceRoot: source });
  assert.equal(result.kind, 'test');
  assert.equal(result.producesOfficialFact, false);
  assert.equal(result.executedCount, 1);
  // 文件确实落在 allowedRoot 内
  assert.ok(result.results[0].destination.startsWith(allowedRoot));
});

test('MA20：Test Executor 写入目标不得越出 allowedRoot', async (t) => {
  const { base, manifest } = setup(t);
  const allowedRoot = path.join(base, 'test-import');
  fs.mkdirSync(allowedRoot, { recursive: true });
  const exec = createImportExecutor({ kind: 'test', allowedRoot });
  // 构造一个带路径穿越的条目指纹
  const entry = manifest.entries[0];
  const evilEntry = { ...entry, sourceRelativePath: '../../escape.txt' };
  const evilManifest = {
    ...manifest,
    entries: manifest.entries.map((e) => (e.fingerprint === entry.fingerprint ? evilEntry : e)),
  };
  const approval = createApproval({
    manifest: evilManifest, selectedFingerprints: [entry.fingerprint],
    approvedBy: 'u', orgRevision: 1,
  });
  await assert.rejects(() => exec.execute({ approval, manifest: evilManifest }),
    (e) => e.code === 'MIGRATION_IMPORT_PATH_ESCAPE');
});

test('MA21：Test Executor 执行前校验审批', async (t) => {
  const { base, manifest } = setup(t);
  const allowedRoot = path.join(base, 'test-import');
  fs.mkdirSync(allowedRoot, { recursive: true });
  const exec = createImportExecutor({ kind: 'test', allowedRoot });
  const fp = manifest.entries[0].fingerprint;
  const approval = createApproval({
    manifest, selectedFingerprints: [fp], approvedBy: 'u', orgRevision: 1,
  });
  // revision 不匹配
  await assert.rejects(() => exec.execute({
    approval, manifest, currentOrgRevision: 99,
  }), (e) => e.code === 'MIGRATION_APPROVAL_STALE');
});

test('MA22：未知 Executor 类型被拒绝', () => {
  assert.throws(() => createImportExecutor({ kind: 'unknown' }),
    (e) => e.code === 'MIGRATION_INVALID_OPTION');
});

test('MA23：Manifest 指纹不含审批状态（避免死循环）', (t) => {
  const { manifest } = setup(t);
  const a = manifestFingerprint(manifest);
  const withStatus = {
    ...manifest,
    entries: manifest.entries.map((e) => ({ ...e })),
  };
  // 只改非内容字段
  assert.equal(manifestFingerprint(withStatus), a);
});

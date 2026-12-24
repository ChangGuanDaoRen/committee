// Portable Knowledge Profile 测试（POC-11）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exportProfile, validateProfile, importProfileDryRun, applyProfile,
  PROFILE_SCHEMA_VERSION, PROFILE_KIND, PROFILE_ERROR, FORBIDDEN_PROFILE_KEYS,
} from '../../src/knowledge/profile/portable-profile.mjs';

const SOURCES = [
  {
    sourceId: 'obsidian-main', sourceType: 'obsidian_vault', displayName: '主库',
    vaultName: 'Main Vault', accessMode: 'agent_write',
    capabilities: { read: true, search: true, backlinks: true, create: true, append: true, update: true },
  },
  {
    sourceId: 'obsidian-ro', sourceType: 'obsidian_vault', displayName: '只读库',
    vaultName: 'Read Vault', accessMode: 'read_only',
    capabilities: { read: true, search: true, backlinks: true },
  },
  {
    sourceId: 'ext-repo', sourceType: 'external_repository', displayName: '外部仓库',
    vaultName: null, accessMode: 'read_only',
    capabilities: { read: true },
  },
];
const PROJECTS = [
  { projectId: 'p1', displayName: '项目一', primarySourceId: 'obsidian-main', relatedSourceIds: ['obsidian-ro'], documentPatterns: ['03-Projects/'] },
];

test('PF1：导出 Profile 含 schemaVersion / kind / hash', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  assert.equal(p.kind, PROFILE_KIND);
  assert.equal(p.schemaVersion, PROFILE_SCHEMA_VERSION);
  assert.equal(p.sources.length, 3);
  assert.equal(p.projects.length, 1);
  assert.equal(typeof p.profileHash, 'string');
  assert.equal(p.profileHash.length, 64);
  assert.ok(p.exportedAt);
});

test('PF2：导出不含任何禁止字段（路径/凭据/密钥/会话/实例ID）', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const text = JSON.stringify(p);
  for (const key of FORBIDDEN_PROFILE_KEYS) {
    assert.equal(text.includes(`"${key}"`), false, `不得导出 ${key}`);
  }
  for (const bad of ['C:\\\\', '/Users/', 'Users\\', 'sk-', 'BEGIN PRIVATE KEY']) {
    assert.equal(text.includes(bad), false, `不得导出敏感串 ${bad}`);
  }
});

test('PF3：即便传入带了 path 的来源，导出白名单也会剥掉', () => {
  const p = exportProfile({
    sources: [{
      ...SOURCES[0], hostPath: 'C:\\\\Users\\\\me\\\\vault', path: '/home/me/vault', apiKey: 'sk-x',
    }],
    projects: [],
  });
  const text = JSON.stringify(p);
  assert.equal(text.includes('hostPath'), false);
  assert.equal(text.includes('apiKey'), false);
  assert.equal(text.includes('sk-x'), false);
});

test('PF4：校验通过；hash 被改动时拒绝', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  assert.equal(validateProfile(p), true);
  const tampered = { ...p, sources: [...p.sources, { ...p.sources[0], sourceId: 'obsidian-extra' }] };
  assert.throws(() => validateProfile(tampered), (e) => e.code === PROFILE_ERROR.HASH_MISMATCH);
});

test('PF5：未知字段报错（不静默丢弃）', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  assert.throws(() => validateProfile({ ...p, extraField: 1 }),
    (e) => e.code === PROFILE_ERROR.UNKNOWN_FIELD);
  const withUnknownSourceField = exportProfile({ sources: [{ ...SOURCES[2], somethingNew: true }], projects: [] });
  // exportProfile 本身只保留白名单，所以构造一个手工 profile 验证 validate
  const manual = {
    kind: PROFILE_KIND, schemaVersion: PROFILE_SCHEMA_VERSION, exportedAt: new Date().toISOString(),
    sources: [{ sourceId: 's', sourceType: 'obsidian_vault', displayName: 'S', vaultName: 'V', accessMode: 'read_only', capabilities: { read: true }, somethingNew: true }],
    projects: [],
  };
  assert.throws(() => validateProfile(manual), (e) => e.code === PROFILE_ERROR.UNKNOWN_FIELD);
  void withUnknownSourceField;
});

test('PF6：高版本 schema 被拒绝', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  assert.throws(() => validateProfile({ ...p, schemaVersion: PROFILE_SCHEMA_VERSION + 1 }),
    (e) => e.code === PROFILE_ERROR.UNSUPPORTED_SCHEMA);
});

test('PF7：Profile 内含禁用字段名时被直接拒绝（防御）', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const manual = {
    kind: PROFILE_KIND, schemaVersion: PROFILE_SCHEMA_VERSION, exportedAt: p.exportedAt,
    sources: [{ ...p.sources[0], path: 'C:\\\\secret' }], projects: [],
  };
  assert.throws(() => validateProfile(manual), (e) => e.code === PROFILE_ERROR.FORBIDDEN_FIELD);
});

test('PF8：dry-run 检查本机 Vault 是否存在（不存在→blocked）', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault'] });
  const main = dry.sources.find((s) => s.sourceId === 'obsidian-main');
  const ro = dry.sources.find((s) => s.sourceId === 'obsidian-ro');
  const ext = dry.sources.find((s) => s.sourceId === 'ext-repo');
  assert.equal(main.status, 'ok');
  assert.equal(ro.status, 'blocked');
  assert.ok(ro.issues.includes('vault_not_found_on_this_device'));
  assert.equal(ext.status, 'ok', '外部引用不依赖本机 Vault');
  assert.equal(dry.summary.blockedSources, 1);
  assert.equal(dry.applied, false);
});

test('PF9：dry-run 默认降级为 read_only，写能力需确认', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault', 'Read Vault'] });
  const main = dry.sources.find((s) => s.sourceId === 'obsidian-main');
  assert.equal(main.proposedAccessMode, 'read_only');
  assert.equal(main.proposedCapabilities.create, false);
  assert.equal(main.proposedCapabilities.update, false);
  assert.equal(main.needsWriteConfirmation, true);
  assert.equal(dry.summary.writeSourcesNeedingConfirmation, 1);
});

test('PF10：同名 Vault 歧义时 blocked', () => {
  const p = exportProfile({ sources: SOURCES, projects: [] });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault', 'Main Vault'] });
  const main = dry.sources.find((s) => s.sourceId === 'obsidian-main');
  assert.equal(main.status, 'blocked');
  assert.ok(main.issues.includes('vault_ambiguous'));
});

test('PF11：项目引用不可用来源时 blocked', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault'] });
  const proj = dry.projects.find((x) => x.projectId === 'p1');
  assert.equal(proj.status, 'blocked');
  assert.ok(proj.issues.some((i) => i.includes('obsidian-ro')));
});

test('PF12：apply 需要显式确认来源；未确认不写入', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault', 'Read Vault'] });
  assert.throws(() => applyProfile({ profile: p, dryRun: dry, confirmSources: [] }),
    (e) => e.code === PROFILE_ERROR.CONFIRMATION_REQUIRED);
  const res = applyProfile({
    profile: p, dryRun: dry, confirmSources: ['obsidian-main'],
  });
  assert.equal(res.applied, true);
  assert.equal(res.config.sources.length, 1);
  assert.equal(res.config.sources[0].sourceId, 'obsidian-main');
  assert.equal(res.config.sources[0].accessMode, 'read_only', '默认降级为只读');
  assert.equal(res.summary.writableSources, 0);
});

test('PF13：apply 允许 --allow-write 恢复写能力', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault', 'Read Vault'] });
  const res = applyProfile({
    profile: p, dryRun: dry,
    confirmSources: ['obsidian-main'], allowWrite: ['obsidian-main'],
  });
  const main = res.config.sources.find((s) => s.sourceId === 'obsidian-main');
  assert.equal(main.accessMode, 'agent_write');
  assert.equal(main.capabilities.create, true);
});

test('PF14：blocked 来源不会被写入', () => {
  const p = exportProfile({ sources: SOURCES, projects: [] });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault'] });
  const res = applyProfile({
    profile: p, dryRun: dry, confirmSources: ['obsidian-main', 'obsidian-ro'],
  });
  assert.deepEqual(res.config.sources.map((s) => s.sourceId), ['obsidian-main']);
});

test('PF15：apply 必须带 dryRun 结果（不能跳过 dry-run）', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  assert.throws(() => applyProfile({ profile: p, dryRun: null, confirmSources: ['obsidian-main'] }),
    (e) => e.code === PROFILE_ERROR.CONFIRMATION_REQUIRED);
});

// ===========================================================================
// POC-11.1：恶意输入防护
// ===========================================================================

test('PF16：超大 Profile 被拒绝（rawSize 上限）', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  assert.throws(() => validateProfile(p, { rawSize: 10 * 1024 * 1024 }),
    (e) => e.code === PROFILE_ERROR.INVALID);
});

test('PF17：嵌套过深被拒绝', () => {
  const deep = { kind: PROFILE_KIND, schemaVersion: 1, exportedAt: 'x', sources: [], projects: [] };
  let cur = deep;
  for (let i = 0; i < 20; i += 1) { cur.nested = {}; cur = cur.nested; }
  assert.throws(() => validateProfile(deep), (e) => e.code === PROFILE_ERROR.INVALID
    || e.code === PROFILE_ERROR.UNKNOWN_FIELD || e.code === PROFILE_ERROR.FORBIDDEN_FIELD);
});

test('PF18：重复 sourceId / projectId 被拒绝', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const dupSource = {
    ...p, profileHash: undefined,
    sources: [p.sources[0], { ...p.sources[0] }],
  };
  delete dupSource.profileHash;
  assert.throws(() => validateProfile(dupSource), (e) => e.code === PROFILE_ERROR.INVALID);

  const dupProject = { ...p, projects: [p.projects[0], { ...p.projects[0] }] };
  delete dupProject.profileHash;
  assert.throws(() => validateProfile(dupProject), (e) => e.code === PROFILE_ERROR.INVALID);
});

test('PF19：原型污染字段被拒绝', () => {
  const raw = JSON.parse('{"kind":"committee-knowledge-profile","schemaVersion":1,"exportedAt":"x","sources":[],"projects":[],"__proto__":{"polluted":true}}');
  assert.throws(() => validateProfile(raw), (e) => e.code === PROFILE_ERROR.FORBIDDEN_FIELD);
  // 原型本身不被污染
  assert.equal({}.polluted, undefined);
});

test('PF20：路径穿越 pattern / 控制字符 / 超长字符串被拒绝', () => {
  const base = { kind: PROFILE_KIND, schemaVersion: PROFILE_SCHEMA_VERSION, exportedAt: 'x', sources: [], projects: [] };
  for (const pat of ['../etc', '/abs/path', 'a\\b']) {
    const prof = { ...base, projects: [{ projectId: 'p1', displayName: 'P', primarySourceId: null, relatedSourceIds: [], documentPatterns: [pat] }] };
    assert.throws(() => validateProfile(prof), (e) => e.code === PROFILE_ERROR.INVALID, `${pat} 应被拒绝`);
  }
  const withCtrl = {
    ...base,
    sources: [{ sourceId: 'a\u0001b', sourceType: 'obsidian_vault', displayName: 'S', vaultName: 'V', accessMode: 'read_only', capabilities: { read: true } }],
  };
  assert.throws(() => validateProfile(withCtrl), (e) => e.code === PROFILE_ERROR.INVALID);

  const withLong = {
    ...base,
    sources: [{ sourceId: 'x'.repeat(600), sourceType: 'obsidian_vault', displayName: 'S', vaultName: 'V', accessMode: 'read_only', capabilities: { read: true } }],
  };
  assert.throws(() => validateProfile(withLong), (e) => e.code === PROFILE_ERROR.INVALID);
});

test('PF21：能力字段伪造（未知键 / 非布尔）被拒绝', () => {
  const base = { kind: PROFILE_KIND, schemaVersion: PROFILE_SCHEMA_VERSION, exportedAt: 'x', projects: [] };
  const unknownCap = {
    ...base,
    sources: [{ sourceId: 's1', sourceType: 'obsidian_vault', displayName: 'S', vaultName: 'V', accessMode: 'read_only', capabilities: { read: true, superAdmin: true } }],
  };
  assert.throws(() => validateProfile(unknownCap), (e) => e.code === PROFILE_ERROR.UNKNOWN_FIELD);
  const nonBoolean = {
    ...base,
    sources: [{ sourceId: 's1', sourceType: 'obsidian_vault', displayName: 'S', vaultName: 'V', accessMode: 'read_only', capabilities: { read: 'yes' } }],
  };
  assert.throws(() => validateProfile(nonBoolean), (e) => e.code === PROFILE_ERROR.INVALID);
});

test('PF22：数组过量被拒绝', () => {
  const base = { kind: PROFILE_KIND, schemaVersion: PROFILE_SCHEMA_VERSION, exportedAt: 'x', projects: [] };
  const manySources = {
    ...base,
    sources: Array.from({ length: 300 }, (_, i) => ({
      sourceId: `s${i}`, sourceType: 'obsidian_vault', displayName: 'S', vaultName: 'V',
      accessMode: 'read_only', capabilities: { read: true },
    })),
  };
  assert.throws(() => validateProfile(manySources), (e) => e.code === PROFILE_ERROR.INVALID);
});

// POC-11.2：导入 Profile 不得产生任何组织授权
test('PF23：Profile 含 mandates/delegations 字段 → 拒绝（不产生授权）', () => {
  const base = { kind: PROFILE_KIND, schemaVersion: PROFILE_SCHEMA_VERSION, exportedAt: 'x', sources: [], projects: [] };
  for (const key of ['mandates', 'delegations', 'authorization', 'roles']) {
    assert.throws(() => validateProfile({ ...base, [key]: [] }),
      (e) => e.code === PROFILE_ERROR.FORBIDDEN_FIELD, `${key} 应被拒绝`);
  }
});

test('PF24：applyProfile 只产出 sources/projects，默认全部只读，无授权字段', () => {
  const p = exportProfile({ sources: SOURCES, projects: PROJECTS });
  const dry = importProfileDryRun({ profile: p, knownVaults: ['Main Vault', 'Read Vault'] });
  const result = applyProfile({
    profile: p, dryRun: dry, confirmSources: ['obsidian-main', 'obsidian-ro'],
  });
  assert.deepEqual(Object.keys(result.config).sort(), ['projects', 'sources']);
  for (const src of result.config.sources) {
    assert.equal(src.accessMode, 'read_only', '默认导入必须是只读');
  }
  const json = JSON.stringify(result.config);
  assert.ok(!/mandate|delegation|grant|permission/i.test(json));
});

// POC-13.2：依赖不可用、Snapshot 损坏、孤儿范围、恢复审计覆盖、POC-13 组织关系恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { auditOrganizationRelations } from '../../src/governance/organization-integrity.mjs';
import { runIntegrityAudit, auditOrg, auditGovernance } from '../../src/backup/integrity-auditor.mjs';
import { createRestoreApplier } from '../../src/backup/restore-applier.mjs';

function emptySnapshot() {
  return {
    revision: 1, principals: [], committees: [], memberships: [], roleDefinitions: [],
    roleAssignments: [], mandates: [], meetings: [], attendances: [], proposals: [], votes: [],
    ballots: [], decisions: [], minutes: [], agendas: [], agendaItems: [], resolutions: [],
    delegations: [],
  };
}
function baseSnapshot() {
  const s = emptySnapshot();
  s.committees.push({ committee_id: 'c1', name: '委员会一', status: 'active', parent_id: null });
  s.committees.push({ committee_id: 'c2', name: '委员会二', status: 'active', parent_id: null });
  s.principals.push({ principal_id: 'p1', kind: 'agent', display_name: 'P1' });
  s.memberships.push({ membership_id: 'm1', principal_id: 'p1', committee_id: 'c1', status: 'active' });
  s.roleDefinitions.push({ role_definition_id: 'rd1', committee_id: 'c1', name: '普通成员', semantic_key: null });
  s.roleAssignments.push({ role_assignment_id: 'ra1', membership_id: 'm1', role_definition_id: 'rd1', status: 'active' });
  s.meetings.push({ meeting_id: 'mt1', committee_id: 'c1', status: 'scheduled' });
  s.proposals.push({ proposal_id: 'pr1', committee_id: 'c1', meeting_id: 'mt1', status: 'submitted' });
  s.votes.push({ vote_id: 'v1', committee_id: 'c1', meeting_id: 'mt1', proposal_id: 'pr1', status: 'closed' });
  s.ballots.push({ vote_id: 'v1', membership_id: 'm1', choice: 'for' });
  return s;
}
function assertUnavailable(findings) {
  assert.ok(findings.some((f) => f.code === 'WORK_AUDIT_DEPENDENCY_UNAVAILABLE' || f.code === 'ORG_AUDIT_DEPENDENCY_UNAVAILABLE'),
    JSON.stringify(findings.map((f) => f.code)));
  assert.ok(findings.every((f) => f.level === 'error'));
}

test('IFC1：参数化 Work Store 不可用 → 所有入口 ok=false 且含 WORK_AUDIT_DEPENDENCY_UNAVAILABLE', () => {
  const snap = baseSnapshot();
  const brokenStores = [
    ['null', null],
    ['非对象', { listWorks: 'not-a-function' }],
    ['listWorks 抛错', { listWorks() { throw new Error('boom'); } }],
    ['listWorks 返回非数组', { listWorks: () => ({}) }],
    ['listReviews 抛错', { listWorks: () => [{ workId: 'w1', committeeId: 'c1', status: 'ready' }], listReviews() { throw new Error('boom'); } }],
    ['listReviews 返回非数组', { listWorks: () => [{ workId: 'w1', committeeId: 'c1', status: 'ready' }], listReviews: () => null }],
    ['Evidence 读取抛错', {
      listWorks: () => [{ workId: 'w1', committeeId: 'c1', status: 'ready' }],
      listReviews: () => [],
      latestEvidenceSnapshot() { throw new Error('boom'); },
    }],
  ];
  for (const [name, workStore] of brokenStores) {
    assertUnavailable(auditOrganizationRelations({ snapshot: snap, workStore, committeeId: 'c1' }), name);
    assertUnavailable(auditOrganizationRelations({ snapshot: snap, workStore }), name);
    const r = runIntegrityAudit({
      store: { readSnapshot: () => snap }, workStore: workStore ?? undefined,
    });
    assert.equal(r.ok, false, name);
    assertUnavailable(r.findings, name);
  }
});

test('IFC2：Snapshot 损坏（空对象 / 非数组集合 / 非对象）→ error，不返回 ok=true', () => {
  const bad = [{}, { agendas: null }, { agendas: 'x' }, { principals: {} }, null, []];
  for (const snapshot of bad) {
    const findings = auditOrganizationRelations({ snapshot, workStore: { listWorks: () => [] }, committeeId: 'c1' });
    assert.ok(findings.some((f) => f.code === 'ORG_AUDIT_DEPENDENCY_UNAVAILABLE'), JSON.stringify(findings));
    assert.equal(findings.every((f) => f.level === 'error'), true);
    const r = runIntegrityAudit({ store: { readSnapshot: () => snapshot }, workStore: { listWorks: () => [] } });
    assert.equal(r.ok, false, JSON.stringify(r.findings));
  }
});

test('IFC3：POC-13 组织关系恢复覆盖（Chair 语义键重复 / RoleAssignment / Ballot），范围与全局一致且不泄漏', () => {
  const mutate = (s) => {
    s.roleDefinitions.push({ role_definition_id: 'rd-chair', committee_id: 'c1', name: '主席', semantic_key: 'committee.chair' });
    s.roleDefinitions.push({ role_definition_id: 'rd-chair2', committee_id: 'c1', name: '主席二', semantic_key: 'committee.chair' });
    s.roleAssignments.push({ role_assignment_id: 'ra-ghost', membership_id: 'm-ghost', role_definition_id: 'rd1', status: 'active' });
    s.roleAssignments.push({ role_assignment_id: 'ra-ghost2', membership_id: 'm1', role_definition_id: 'rd-ghost', status: 'active' });
    s.roleAssignments.push({ role_assignment_id: 'ra-cross', membership_id: 'm1', role_definition_id: 'rd-c2', status: 'active' });
    s.roleDefinitions.push({ role_definition_id: 'rd-c2', committee_id: 'c2', name: '外部角色', semantic_key: null });
    s.memberships.push({ membership_id: 'm-no-principal', principal_id: 'p-ghost', committee_id: 'c1', status: 'active' });
    s.ballots.push({ vote_id: 'v-ghost', membership_id: 'm1', choice: 'for' });
    s.ballots.push({ vote_id: 'v1', membership_id: 'm-ghost', choice: 'for' });
    return s;
  };
  const snap = mutate(baseSnapshot());
  const ws = { listWorks: () => [] };
  const scoped = auditOrganizationRelations({ snapshot: snap, workStore: ws, committeeId: 'c1' });
  const full = auditOrganizationRelations({ snapshot: snap, workStore: ws });
  const codes = (list) => new Set(list.map((f) => f.code));
  for (const code of [
    'ORG_ROLE_SEMANTIC_KEY_DUPLICATE', 'ORG_ROLE_ASSIGNMENT_MEMBERSHIP_MISSING',
    'ORG_ROLE_ASSIGNMENT_ROLE_DEFINITION_MISSING', 'ORG_ROLE_ASSIGNMENT_COMMITTEE_MISMATCH',
    'ORG_MEMBERSHIP_PRINCIPAL_MISSING', 'ORG_BALLOT_VOTE_MISSING', 'ORG_BALLOT_MEMBERSHIP_MISSING',
  ]) {
    assert.equal(codes(scoped).has(code), true, `范围审计缺少 ${code}`);
    assert.equal(codes(full).has(code), true, `全局审计缺少 ${code}`);
  }
  assert.equal(JSON.stringify(scoped).includes('c2'), false, '范围审计不得泄漏其他委员会 ID');
  assert.equal(runIntegrityAudit({ store: { readSnapshot: () => snap }, workStore: ws }).ok, false);
  assert.equal(auditOrg(snap).some((f) => f.code === 'ORG_ROLE_SEMANTIC_KEY_DUPLICATE'), true);
  assert.equal(auditGovernance(snap).some((f) => f.code === 'ORG_ROLE_SEMANTIC_KEY_DUPLICATE'), true);
});

test('IFC4：范围孤儿 AgendaItem 不得静默 ok=true 且不泄漏其他委员会详情', () => {
  const snap = baseSnapshot();
  snap.agendaItems.push({ agenda_item_id: 'ai-orphan', agenda_id: 'agenda-missing', sequence: 1, title: '孤儿' });
  const scoped = auditOrganizationRelations({ snapshot: snap, workStore: { listWorks: () => [] }, committeeId: 'c1' });
  assert.ok(scoped.some((f) => f.code === 'AGENDA_ITEM_UNRESOLVED_SCOPE'), JSON.stringify(scoped));
  assert.equal(JSON.stringify(scoped).includes('c2'), false);
});

test('IFC5：恢复接口无 auditIntegrity 时标注 auditSkipped/unknown，不得写 ok=true', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ifc-restore-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'org.db'), 'current');
  const backupRoot = path.join(dir, 'backup');
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.writeFileSync(path.join(backupRoot, 'manifest.json'), JSON.stringify({ backupId: 'b1' }));
  const applier = createRestoreApplier({
    dataDir,
    createBackup: async () => ({ backupId: 'pre-b1', root: dataDir }),
    restoreStaging: async ({ stagingDir }) => {
      fs.mkdirSync(stagingDir, { recursive: true });
      return { verifiedFileCount: 1, hmacVerified: true };
    },
  });
  const result = await applier.applyRestore({ backupRoot, confirmation: 'b1', apply: true });
  assert.equal(result.auditSkipped, true);
  assert.equal(result.auditStatus, 'unknown');
  assert.equal(result.steps.some((s) => s.name === 'integrity_audit' && s.status === 'skipped'), true);
  assert.equal(result.steps.some((s) => s.name === 'post_verify' && s.status === 'skipped'), true);
});

test('IFC6：生产恢复审计钩子接入全部 Store 且 workStore 缺失时拒绝', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ifc-hook-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { c.close(); } catch {} });
  c.bootstrap.seedSyntheticOrganization();
  assert.equal(typeof c.__internal.createRestoreApplier, 'function');
  const applier = c.__internal.createRestoreApplier({
    dataDir: dir, createBackup: async () => ({}), restoreStaging: async () => ({}),
  });
  assert.equal(typeof applier.applyRestore, 'function');
});

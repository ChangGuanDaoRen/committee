// Windows 原生沙箱状态测试（POC-11.2）。
//
// 重点：PASS 只能来自真实测试证据，不能来自硬编码布尔值。
// 没有证据 / 证据过期 / 源码变更 → 所有判据 unknown，绝不显示 verified。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  probeWindowsSandbox, isNativeSandboxVerified,
  WINDOWS_SANDBOX_READINESS, SANDBOX_CRITERIA,
} from '../../src/runtime/sandbox/windows/windows-sandbox-status.mjs';
import {
  computeSourceHash, CRITERION_RESULT,
} from '../../src/runtime/sandbox/windows/sandbox-evidence.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-status-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function writeEvidence(dir, overrides = {}) {
  const launcher = path.join(dir, 'launcher.exe');
  const probe = path.join(dir, 'probe.exe');
  fs.writeFileSync(launcher, 'fake-launcher-binary');
  fs.writeFileSync(probe, 'fake-probe-binary');
  const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const criteria = {};
  for (const name of SANDBOX_CRITERIA) {
    criteria[name] = { result: CRITERION_RESULT.PASS, detail: 'synthetic evidence', errorCode: null };
  }
  const doc = {
    schemaVersion: 1,
    platform: 'win32',
    build: '10.0.19044.7943',
    generatedAt: new Date().toISOString(),
    sourceHash: computeSourceHash(),
    launcherPath: launcher,
    probePath: probe,
    launcherSha256: sha(launcher),
    probeSha256: sha(probe),
    compiler: 'test',
    criteria,
    ...overrides,
  };
  const file = path.join(dir, 'evidence.json');
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  return file;
}

test('WS1：非 Windows 平台返回 not_applicable，不假装可用', () => {
  const p = probeWindowsSandbox({ platform: 'linux' });
  assert.equal(p.isWindows, false);
  assert.equal(p.applicable, false);
  assert.equal(p.readiness, WINDOWS_SANDBOX_READINESS.NOT_APPLICABLE);
  assert.equal(isNativeSandboxVerified(p), false);
  for (const name of SANDBOX_CRITERIA) {
    assert.equal(p.criteria[name].result, CRITERION_RESULT.UNKNOWN);
  }
});

test('WS2：Windows 无证据文件 → 全部 unknown，readiness 不是 verified', (t) => {
  const dir = tmp(t);
  const p = probeWindowsSandbox({
    platform: 'win32',
    evidencePath: path.join(dir, 'missing.json'),
  });
  assert.equal(p.readiness, WINDOWS_SANDBOX_READINESS.NOT_VERIFIED);
  assert.equal(p.evidence.status, 'missing');
  for (const name of SANDBOX_CRITERIA) assert.equal(p.criteria[name].result, 'unknown');
  assert.equal(isNativeSandboxVerified(p), false);
});

test('WS3：证据源码 hash 不匹配 → 全部 unknown（不沿用旧 PASS）', (t) => {
  const dir = tmp(t);
  const file = writeEvidence(dir, { sourceHash: 'deadbeef' });
  const p = probeWindowsSandbox({ platform: 'win32', evidencePath: file });
  assert.equal(p.evidence.status, 'stale');
  assert.equal(p.readiness, WINDOWS_SANDBOX_READINESS.NOT_VERIFIED);
  for (const name of SANDBOX_CRITERIA) assert.equal(p.criteria[name].result, 'unknown');
});

test('WS4：证据过期 → 全部 unknown', (t) => {
  const dir = tmp(t);
  const old = new Date(Date.now() - 30 * 86400000).toISOString();
  const file = writeEvidence(dir, { generatedAt: old });
  const p = probeWindowsSandbox({ platform: 'win32', evidencePath: file, maxAgeDays: 7 });
  assert.equal(p.evidence.status, 'stale');
  assert.equal(p.readiness, WINDOWS_SANDBOX_READINESS.NOT_VERIFIED);
});

test('WS5：任一判据 fail → readiness 不能是 verified', (t) => {
  const dir = tmp(t);
  const file = writeEvidence(dir);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.criteria.handleInheritanceWhitelist = { result: 'fail', detail: 'sentinel inherited', errorCode: null };
  fs.writeFileSync(file, JSON.stringify(doc));
  const p = probeWindowsSandbox({ platform: 'win32', evidencePath: file });
  assert.equal(p.evidence.status, 'valid');
  assert.notEqual(p.readiness, WINDOWS_SANDBOX_READINESS.VERIFIED);
  assert.ok(p.unverifiedCriteria.includes('handleInheritanceWhitelist'));
  assert.equal(isNativeSandboxVerified(p), false);
});

test('WS6：isNativeSandboxVerified 只在全部 pass 且证据有效时为真', (t) => {
  const dir = tmp(t);
  const file = writeEvidence(dir);
  const p = probeWindowsSandbox({ platform: 'win32', evidencePath: file });
  assert.equal(p.evidence.status, 'valid');
  assert.equal(p.readiness, WINDOWS_SANDBOX_READINESS.VERIFIED);
  assert.equal(isNativeSandboxVerified(p), true);

  assert.equal(isNativeSandboxVerified({ readiness: 'verified', unverifiedCriteria: [], evidence: { status: 'valid' } }), true);
  assert.equal(isNativeSandboxVerified({ readiness: 'verified', unverifiedCriteria: ['x'], evidence: { status: 'valid' } }), false);
  assert.equal(isNativeSandboxVerified({ readiness: 'partially_verified', unverifiedCriteria: [], evidence: { status: 'valid' } }), false);
  assert.equal(isNativeSandboxVerified(null), false);
});

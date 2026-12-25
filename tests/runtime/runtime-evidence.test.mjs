import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { recordRuntimeIntegration, loadRuntimeIntegration, listRuntimeIntegrationEvidence } from '../../src/runtime/sandbox/windows/runtime-integration-evidence.mjs';

const skip = process.platform !== 'win32' ? 'Windows-only runtime evidence test' : false;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poc12-evidence-'));
  const launcher = path.join(dir, 'launcher.exe');
  fs.writeFileSync(launcher, 'fake-launcher-binary');
  const old = { dir: process.env.COMMITTEE_RUNTIME_EVIDENCE_DIR, key: process.env.COMMITTEE_EVIDENCE_KEY_FILE, sandbox: process.env.COMMITTEE_SANDBOX_EVIDENCE };
  process.env.COMMITTEE_RUNTIME_EVIDENCE_DIR = path.join(dir, 'runtime-integration');
  process.env.COMMITTEE_EVIDENCE_KEY_FILE = path.join(dir, 'key.bin');
  process.env.COMMITTEE_SANDBOX_EVIDENCE = path.join(dir, 'sandbox-evidence.json');
  t.after(() => {
    if (old.dir === undefined) delete process.env.COMMITTEE_RUNTIME_EVIDENCE_DIR; else process.env.COMMITTEE_RUNTIME_EVIDENCE_DIR = old.dir;
    if (old.key === undefined) delete process.env.COMMITTEE_EVIDENCE_KEY_FILE; else process.env.COMMITTEE_EVIDENCE_KEY_FILE = old.key;
    if (old.sandbox === undefined) delete process.env.COMMITTEE_SANDBOX_EVIDENCE; else process.env.COMMITTEE_SANDBOX_EVIDENCE = old.sandbox;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, launcher };
}

function record(launcher, runId = 'run-e1') {
  return recordRuntimeIntegration({
    runId, adapterId: 'controlled-worker', providerId: 'windows-appcontainer',
    launcherPath: launcher, launcherSha256: crypto.createHash('sha256').update(fs.readFileSync(launcher)).digest('hex'),
    workerPid: 4242, launcherPid: 4241, appContainerSid: 'S-1-15-2-1', jobFingerprint: 'memory=256MB',
    nonce: 'nonce-1', jobObject: 'assigned', workspace: path.dirname(launcher),
    tokenVerified: true, jobVerified: true,
  });
}

test('EV1：每 Run HMAC 证据可查询且通过校验', { skip }, (t) => {
  const { launcher } = setup(t);
  record(launcher);
  const loaded = loadRuntimeIntegration({ runId: 'run-e1' });
  assert.equal(loaded.status, 'valid');
  assert.equal(loaded.doc.workerPid, 4242);
  assert.equal(loaded.doc.appContainerSid, 'S-1-15-2-1');
  assert.equal(listRuntimeIntegrationEvidence().length, 1);
});

test('EV2：篡改签名/内容被拒绝', { skip }, (t) => {
  const { dir, launcher } = setup(t);
  record(launcher);
  const file = path.join(dir, 'runtime-integration', 'run-e1.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.workerPid = 9999;
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.equal(loadRuntimeIntegration({ runId: 'run-e1' }).status, 'invalid');
});

test('EV3：runId 不匹配/证据缺失被拒绝', { skip }, (t) => {
  const { launcher } = setup(t);
  record(launcher, 'run-e1');
  assert.equal(loadRuntimeIntegration({ runId: 'run-other' }).status, 'missing');
});

test('EV4：旧 schema/无签名证据不被视为 verified', { skip }, (t) => {
  const { dir, launcher } = setup(t);
  record(launcher);
  const file = path.join(dir, 'runtime-integration', 'run-e1.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete doc.signature;
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.equal(loadRuntimeIntegration({ runId: 'run-e1' }).status, 'invalid');
});

test('EV5：HMAC key 缺失/损坏/轮换后证据验证失败', { skip }, (t) => {
  const { dir, launcher } = setup(t);
  record(launcher);
  assert.equal(loadRuntimeIntegration({ runId: 'run-e1' }).status, 'valid');
  const keyFile = path.join(dir, 'key.bin');
  const original = fs.readFileSync(keyFile);
  fs.writeFileSync(keyFile, Buffer.alloc(32, 0x42));
  assert.equal(loadRuntimeIntegration({ runId: 'run-e1' }).status, 'invalid');
  fs.rmSync(keyFile);
  record(launcher);
  assert.equal(loadRuntimeIntegration({ runId: 'run-e1' }).status, 'valid');
  fs.writeFileSync(keyFile, original);
  assert.equal(loadRuntimeIntegration({ runId: 'run-e1' }).status, 'invalid');
});

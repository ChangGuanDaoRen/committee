// POC-12.5：Run Request 幂等与 Admission 跨进程竞争（真实独立 SQLite Connection）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRunStore } from '../../src/runtime/run-store.mjs';

const WORKER = path.join(import.meta.dirname, 'support', 'run-store-race-worker.mjs');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function runChild(file, mode, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, file, mode, JSON.stringify(payload)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', () => {
      try { resolve(JSON.parse(out.trim().split('\n').at(-1))); }
      catch { reject(new Error(`worker 输出无法解析：${out} / ${err}`)); }
    });
  });
}

test('RID1：两个独立连接并发提交相同 Request ID + 相同 Fingerprint → 只产生一个 Run', async (t) => {
  const dir = tmpDir(t, 'rid-race-');
  const file = path.join(dir, 'runtime.db');
  // 初始化 schema
  const init = openRunStore({ file }); init.close();
  const startAt = Date.now() + 400;
  const payload = { runId: 'run-a', requestId: 'req-same', fingerprint: 'fp-same', startAt };
  const [r1, r2] = await Promise.all([
    runChild(file, 'request', payload),
    runChild(file, 'request', { ...payload, runId: 'run-b' }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.runId, r2.runId);
  const store = openRunStore({ file });
  t.after(() => store.close());
  assert.equal(store.listRuns().length, 1);
  assert.equal(store.listRuns()[0].requestId, 'req-same');
});

test('RID2：两个独立连接并发提交相同 Request ID + 不同 Fingerprint → 一个成功，一个冲突', async (t) => {
  const dir = tmpDir(t, 'rid-conflict-');
  const file = path.join(dir, 'runtime.db');
  const init = openRunStore({ file }); init.close();
  const startAt = Date.now() + 400;
  const [r1, r2] = await Promise.all([
    runChild(file, 'request', { runId: 'run-a', requestId: 'req-x', fingerprint: 'fp-A', startAt }),
    runChild(file, 'request', { runId: 'run-b', requestId: 'req-x', fingerprint: 'fp-B', startAt }),
  ]);
  const okResults = [r1, r2].filter((r) => r.ok);
  const conflicts = [r1, r2].filter((r) => !r.ok);
  assert.equal(okResults.length, 1);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].code, 'RUN_REQUEST_ID_CONFLICT');
  const store = openRunStore({ file });
  t.after(() => store.close());
  assert.equal(store.listRuns().length, 1);
});

test('RID3：多个不同 Request ID 竞争 maxConcurrentRuns=1 → 只有一个执行名额', async (t) => {
  const dir = tmpDir(t, 'rid-admission-');
  const file = path.join(dir, 'runtime.db');
  const init = openRunStore({ file }); init.close();
  const startAt = Date.now() + 400;
  const results = await Promise.all(['r1', 'r2', 'r3'].map((id) => runChild(file, 'request', {
    runId: `run-${id}`, requestId: `req-${id}`, fingerprint: `fp-${id}`, startAt, maxConcurrentRuns: 1,
  })));
  const ok = results.filter((r) => r.ok);
  const limited = results.filter((r) => !r.ok);
  assert.equal(ok.length, 1);
  assert.equal(limited.length, 2);
  assert.ok(limited.every((r) => r.code === 'RUN_CONCURRENCY_LIMIT'));
  const store = openRunStore({ file });
  t.after(() => store.close());
  assert.equal(store.listRuns().length, 1);
});

test('RID4：重启后相同 Request ID + 相同 Fingerprint 仍为 Replay；不同 Fingerprint 冲突', async (t) => {
  const dir = tmpDir(t, 'rid-restart-');
  const file = path.join(dir, 'runtime.db');
  const init = openRunStore({ file }); init.close();
  const first = await runChild(file, 'request', { runId: 'run-a', requestId: 'req-r', fingerprint: 'fp-1' });
  assert.equal(first.ok, true);
  const replay = await runChild(file, 'request', { runId: 'run-b', requestId: 'req-r', fingerprint: 'fp-1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.runId, 'run-a');
  const conflict = await runChild(file, 'request', { runId: 'run-c', requestId: 'req-r', fingerprint: 'fp-2' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'RUN_REQUEST_ID_CONFLICT');
  const store = openRunStore({ file });
  t.after(() => store.close());
  assert.equal(store.listRuns().length, 1);
});

test('RID5：Outbox 写入失败时 RunRequested 整体回滚（无僵尸 Run）', (t) => {
  const dir = tmpDir(t, 'rid-atomic-');
  const store = openRunStore({ file: path.join(dir, 'runtime.db') });
  t.after(() => store.close());
  // 预先占用同一 commandId → Outbox 插入冲突
  store.putOutbox({ commandId: 'disp-dup', runId: 'run-other', adapterId: 'fake', payload: {}, state: 'pending' });
  assert.throws(() => store.appendEventsWithOutbox(
    [{
      runId: 'run-atomic', eventType: 'RunRequested', adapterId: 'fake',
      payload: { principalId: 'p', membershipId: 'm', committeeId: 'c', mandateIds: [], organizationRevision: 1, policyVersion: 'v', adapterId: 'fake', adapterVersion: '1', requestId: 'req-a', requestFingerprint: 'fp', text: 'x' },
      idempotencyKey: 'requested:req-a',
    }],
    { commandId: 'disp-dup', runId: 'run-atomic', adapterId: 'fake', payload: {}, state: 'pending', requestFingerprint: 'fp' },
    { admission: { maxConcurrentRuns: 5 } },
  ));
  assert.equal(store.getRun('run-atomic'), null, 'RunRequested 必须随 Outbox 失败一起回滚');
  assert.equal(store.readRunEvents('run-atomic').length, 0);
});

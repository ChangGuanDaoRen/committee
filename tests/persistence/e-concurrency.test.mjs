// 测试 E：并发写入 —— 多连接/多请求竞争同一流时，版本与顺序必须安全。
//
// 说明：node:sqlite 是同步 API，同一进程内不会真正并行执行。本测试用两种方式逼近真实并发：
// 1) 多连接交替写入（模拟多进程/多请求持有独立连接）；
// 2) 真实 worker_threads 多线程同时写同一文件，验证 SQLite 写锁与唯一约束兜底。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath } from './helpers.mjs';
import { openStoreWithRawAccess, rawQuery } from './raw-access.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('E1：多连接交替写入，版本连续且无重复', async (t) => {
  const dir = makeTempDir('committee-e1-');
  const file = dbPath(dir);
  const a = openOrgStore({ file });
  const b = openOrgStore({ file, busyTimeoutMs: 2000 });
  t.after(() => { a.close(); b.close(); removeDir(dir); });

  // 交替写入 10 条
  for (let i = 0; i < 10; i += 1) {
    const store = i % 2 === 0 ? a : b;
    store.appendEvent({
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: `p-${i}`, displayName: `主体${i}`, kind: 'agent' },
      idempotencyKey: `idem-e1-${i}`,
    });
  }

  const events = a.readEvents('org');
  assert.equal(events.length, 10);
  assert.deepEqual(events.map((e) => e.streamRevision), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(new Set(events.map((e) => e.eventId)).size, 10, 'eventId 不得重复');
  assert.equal(a.currentRevision('org'), 10);
  assert.equal(b.currentRevision('org'), 10, '另一连接读到的版本应一致');
});

test('E2：两个连接用同一 expectedRevision 抢写，只有一个成功', async (t) => {
  const dir = makeTempDir('committee-e2-');
  const file = dbPath(dir);
  const a = openOrgStore({ file });
  const b = openOrgStore({ file, busyTimeoutMs: 2000 });
  t.after(() => { a.close(); b.close(); removeDir(dir); });

  const base = {
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' },
    expectedRevision: 0,
  };
  a.appendEvent(base);

  let success = 0;
  const errors = [];
  for (const store of [a, b]) {
    try {
      store.appendEvent({ ...base, payload: { principalId: 'p-2', displayName: '主体二', kind: 'agent' } });
      success += 1;
    } catch (error) { errors.push(error.code); }
  }

  assert.equal(success, 0, '两人都用过期版本 0，应该都失败');
  assert.deepEqual(errors.sort(), ['ORG_REVISION_CONFLICT', 'ORG_REVISION_CONFLICT']);
  assert.equal(a.readEvents('org').length, 1);
});

test('E3：worker_threads 真并发写入同一文件，事件不丢不重', async (t) => {
  const dir = makeTempDir('committee-e3-');
  const file = dbPath(dir);
  const setup = openOrgStore({ file });
  setup.close();

  const workerFile = path.join(here, 'e-writer.worker.mjs');
  const workers = [];
  const total = 20;

  for (let i = 0; i < total; i += 1) {
    workers.push(new Promise((resolve, reject) => {
      const w = new Worker(workerFile, {
        workerData: { file, index: i },
      });
      w.once('message', resolve);
      w.once('error', reject);
    }));
  }
  const results = await Promise.all(workers);

  const okCount = results.filter((r) => r.ok).length;
  assert.equal(okCount, total, `所有 worker 都应写入成功，实际 ${okCount}/${total}`);

  const store = openOrgStore({ file });
  t.after(() => { store.close(); removeDir(dir); });

  const events = store.readEvents('org');
  assert.equal(events.length, total, '事件总数必须等于写入次数');
  assert.equal(new Set(events.map((e) => e.eventId)).size, total, 'eventId 不得重复');
  assert.deepEqual(
    events.map((e) => e.streamRevision),
    Array.from({ length: total }, (_, i) => i + 1),
    '版本必须连续无空洞',
  );

  const integrity = store.checkIntegrity();
  assert.equal(integrity.ok, true);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('E4：并发下重复幂等键只落一条', async (t) => {
  const dir = makeTempDir('committee-e4-');
  const file = dbPath(dir);
  const setup = openOrgStore({ file });
  setup.close();

  const workerFile = path.join(here, 'e-writer.worker.mjs');
  const sameKey = 'idem-race';
  const workers = Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const w = new Worker(workerFile, {
      workerData: { file, index: 0, sharedIdempotencyKey: sameKey, sameEventId: 'evt-race-1' },
    });
    w.once('message', resolve);
    w.once('error', reject);
  }));
  const results = await Promise.all(workers);

  const store = openOrgStore({ file });
  t.after(() => { store.close(); removeDir(dir); });

  const events = store.readEvents('org');
  assert.equal(events.length, 1, '同一 eventId + 同一幂等键只能有一条事件');
  assert.equal(events[0].eventId, 'evt-race-1');
  assert.equal(store.readProjection().principals.length, 1);
  // 其余 worker 应返回 duplicate=true 或冲突，但都不得新增事件
  assert.equal(results.filter((r) => r.ok).length + results.filter((r) => r.conflict).length, 8);
});

test('E5：文件锁与 WAL 侧车文件存在（证明用了 WAL 而非回滚日志）', async (t) => {
  const dir = makeTempDir('committee-e5-');
  const file = dbPath(dir);
  const store = openStoreWithRawAccess({ file });
  t.after(() => { store.close(); removeDir(dir); });

  store.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' },
  });

  const journalMode = rawQuery(store, 'PRAGMA journal_mode')[0].journal_mode;
  assert.equal(journalMode, 'wal');
  const files = fs.readdirSync(dir);
  assert.ok(files.includes('org.db'), '主库文件应存在');
  assert.ok(
    files.some((f) => f === 'org.db-wal') || files.some((f) => f === 'org.db-shm'),
    `WAL 模式应产生侧车文件，实际：${files.join(',')}`,
  );
});

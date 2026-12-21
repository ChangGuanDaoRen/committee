// 测试 L：真正的 expectedRevision 并发竞争（POC-01.1 / 3.5）。
//
// 与 E2 的区别：E2 是在同一个线程里顺序调用两次，只能证明「第二个被拒」，
// 不能证明「多个写者同时抢同一个版本时只有一个赢」。
// 本测试用 worker_threads + SharedArrayBuffer 屏障，让所有 worker
// 先读到同一版本，再同时进入提交，验证恰好一个成功。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function runRace({ file, expectedRevision, totalWorkers }) {
  const barrierBuffer = new SharedArrayBuffer(8);
  const workers = [];
  for (let i = 0; i < totalWorkers; i += 1) {
    workers.push(new Promise((resolve, reject) => {
      const w = new Worker(path.join(here, 'e-race.worker.mjs'), {
        workerData: { file, index: i, barrierBuffer, totalWorkers, expectedRevision },
      });
      w.once('message', (msg) => { resolve(msg); });
      w.once('error', reject);
      w.once('exit', (code) => {
        if (code !== 0) reject(new Error(`worker ${i} 退出码 ${code}`));
      });
    }));
  }
  return Promise.all(workers);
}

test('L1：8 个 worker 同时用同一 expectedRevision 提交，恰好 1 个成功', async (t) => {
  const dir = makeTempDir('committee-l1-');
  const file = dbPath(dir);

  // 预置 1 条事件，使当前版本为 1
  const setup = openOrgStore({ file });
  setup.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-base', displayName: '基线主体', kind: 'agent' },
    eventId: 'evt-base',
  });
  assert.equal(setup.currentRevision(), 1);
  setup.close();

  const totalWorkers = 8;
  const results = await runRace({ file, expectedRevision: 1, totalWorkers });

  const store = openOrgStore({ file });
  t.after(() => { store.close(); removeDir(dir); });

  // 所有 worker 都必须先读到版本 1（证明起点相同，不是顺序执行）
  assert.equal(results.every((r) => r.phase !== 'precheck'), true,
    `不应有 worker 起点不一致：${JSON.stringify(results.filter((r) => r.phase === 'precheck'))}`);

  const successes = results.filter((r) => r.ok);
  const conflicts = results.filter((r) => !r.ok);

  assert.equal(successes.length, 1, `应恰好 1 个成功，实际 ${successes.length}：${JSON.stringify(results)}`);
  assert.equal(conflicts.length, totalWorkers - 1);
  assert.equal(
    conflicts.every((r) => r.code === 'ORG_REVISION_CONFLICT'),
    true,
    `失败者必须全是 ORG_REVISION_CONFLICT，实际：${JSON.stringify(conflicts.map((r) => r.code))}`,
  );

  // 最终只多了一条事件
  const events = store.readEvents();
  assert.equal(events.length, 2, '基线 1 条 + 胜者 1 条');
  assert.equal(store.currentRevision(), 2);

  // 版本连续
  assert.deepEqual(events.map((e) => e.streamRevision), [1, 2]);

  // 胜者的事件 id 就是成功那个
  const winner = successes[0];
  assert.equal(events[1].eventId, winner.eventId);
  assert.equal(events[1].streamRevision, 2);

  // Projection 与事件一致
  assert.equal(store.verifyProjectionConsistency().ok, true);
  assert.equal(store.readProjection().principals.length, 2);
  assert.equal(store.checkIntegrity().ok, true);
});

test('L2：12 个 worker 抢同一版本，仍然只有一个成功', async (t) => {
  const dir = makeTempDir('committee-l2-');
  const file = dbPath(dir);
  const setup = openOrgStore({ file });
  setup.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-base', displayName: '基线主体', kind: 'agent' },
    eventId: 'evt-base-2',
  });
  setup.close();

  const totalWorkers = 12;
  const results = await runRace({ file, expectedRevision: 1, totalWorkers });

  const store = openOrgStore({ file });
  t.after(() => { store.close(); removeDir(dir); });

  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => r.code === 'ORG_REVISION_CONFLICT').length, totalWorkers - 1);
  assert.equal(store.currentRevision(), 2);
  assert.equal(store.readEvents().length, 2);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('L3：空库上 6 个 worker 抢版本 0', async (t) => {
  const dir = makeTempDir('committee-l3-');
  const file = dbPath(dir);
  const setup = openOrgStore({ file });
  setup.close();

  const totalWorkers = 6;
  const results = await runRace({ file, expectedRevision: 0, totalWorkers });

  const store = openOrgStore({ file });
  t.after(() => { store.close(); removeDir(dir); });

  assert.equal(results.filter((r) => r.ok).length, 1, '空库上也只能有一个拿到版本 1');
  assert.equal(store.currentRevision(), 1);
  assert.equal(store.readEvents().length, 1);
  assert.equal(store.readEvents()[0].streamRevision, 1);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

test('L4：竞争失败不留下任何副作用', async (t) => {
  const dir = makeTempDir('committee-l4-');
  const file = dbPath(dir);
  const setup = openOrgStore({ file });
  setup.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-base', displayName: '基线主体', kind: 'agent' }, eventId: 'evt-b4' });
  const beforeProjection = setup.readProjection();
  setup.close();

  const results = await runRace({ file, expectedRevision: 1, totalWorkers: 10 });

  const store = openOrgStore({ file });
  t.after(() => { store.close(); removeDir(dir); });

  const losers = results.filter((r) => !r.ok && r.code === 'ORG_REVISION_CONFLICT');
  assert.equal(losers.length, 9);

  // 失败者的 eventId 都不应存在
  const ids = new Set(store.readEvents().map((e) => e.eventId));
  for (const loser of losers) {
    assert.equal(ids.has(`evt-race-${loser.index}`), false, `失败者 ${loser.index} 的事件不应落库`);
  }

  // 投影只多了胜者那一条
  const after = store.readProjection();
  assert.equal(after.principals.length, beforeProjection.principals.length + 1);
  assert.equal(store.verifyProjectionConsistency().ok, true);
});

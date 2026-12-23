// Obsidian 请求调度器测试（POC-11）。
//
// [UNIT]：调度器本身不碰真实 CLI；用可控的假执行函数验证并发/合并/缓存语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createObsidianRequestScheduler, SCHEDULER_ERROR,
} from '../../src/knowledge/cli/obsidian-request-scheduler.mjs';
import { createScheduledAdapter } from '../../src/knowledge/cli/scheduled-adapter.mjs';
import { createObsidianCliAdapter } from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ===========================================================================
// 读并发上限
// ===========================================================================

test('SC1：同一 Vault 读并发不超过上限（默认 2）', async () => {
  const sched = createObsidianRequestScheduler({ readConcurrencyPerVault: 2 });
  let active = 0; let peak = 0;
  const jobs = Array.from({ length: 6 }, (_, i) => sched.runRead({
    vault: 'V', command: 'search', args: { i }, useCache: false,
    fn: async () => { active += 1; peak = Math.max(peak, active); await sleep(10); active -= 1; return i; },
  }));
  const results = await Promise.all(jobs);
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
  assert.ok(peak <= 2, `峰值并发应 <= 2，实际 ${peak}`);
  assert.equal(peak, 2, '应真正用到 2 个并发槽位');
});

test('SC2：不同 Vault 可并行（全局上限内）', async () => {
  const sched = createObsidianRequestScheduler({ readConcurrencyPerVault: 1, globalConcurrency: 4 });
  let active = 0; let peak = 0;
  const jobs = ['A', 'B', 'C'].map((v) => sched.runRead({
    vault: v, command: 'list', args: {}, useCache: false,
    fn: async () => { active += 1; peak = Math.max(peak, active); await sleep(10); active -= 1; },
  }));
  await Promise.all(jobs);
  assert.ok(peak >= 2, `不同 Vault 应并行，实际峰值 ${peak}`);
});

test('SC3：全局并发上限生效', async () => {
  const sched = createObsidianRequestScheduler({ readConcurrencyPerVault: 3, globalConcurrency: 2 });
  let active = 0; let peak = 0;
  const jobs = ['A', 'B', 'C', 'D'].map((v) => sched.runRead({
    vault: v, command: 'list', args: {}, useCache: false,
    fn: async () => { active += 1; peak = Math.max(peak, active); await sleep(10); active -= 1; },
  }));
  await Promise.all(jobs);
  assert.ok(peak <= 2, `全局峰值应 <= 2，实际 ${peak}`);
});

// ===========================================================================
// 合并（coalescing）与缓存
// ===========================================================================

test('SC4：相同只读请求在飞行中合并为一次执行', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 1000 });
  let calls = 0;
  const fn = async () => { calls += 1; await sleep(20); return { hits: ['a.md'] }; };
  const [a, b, c] = await Promise.all([
    sched.runRead({ vault: 'V', command: 'search', args: { q: 'x' }, fn }),
    sched.runRead({ vault: 'V', command: 'search', args: { q: 'x' }, fn }),
    sched.runRead({ vault: 'V', command: 'search', args: { q: 'x' }, fn }),
  ]);
  assert.equal(calls, 1, '同一请求只应执行一次');
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.equal(sched.getMetrics().coalesced, 2);
});

test('SC5：参数不同不合并、不串缓存', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 1000 });
  let calls = 0;
  const mk = (q) => sched.runRead({
    vault: 'V', command: 'search', args: { q },
    fn: async () => { calls += 1; return { q }; },
  });
  const [a, b] = await Promise.all([mk('x'), mk('y')]);
  assert.equal(calls, 2);
  assert.equal(a.q, 'x');
  assert.equal(b.q, 'y');
});

test('SC6：参数键顺序不影响命中', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 1000 });
  let calls = 0;
  const fn = async () => { calls += 1; return 1; };
  await sched.runRead({ vault: 'V', command: 'search', args: { a: 1, b: 2 }, fn });
  await sched.runRead({ vault: 'V', command: 'search', args: { b: 2, a: 1 }, fn });
  assert.equal(calls, 1);
});

test('SC7：TTL 内命中缓存，过期后重新执行', async () => {
  let nowMs = 1000;
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 1000, now: () => nowMs });
  let calls = 0;
  const fn = async () => { calls += 1; return calls; };
  assert.equal(await sched.runRead({ vault: 'V', command: 'list', args: {}, fn }), 1);
  nowMs += 500;
  assert.equal(await sched.runRead({ vault: 'V', command: 'list', args: {}, fn }), 1);
  assert.equal(sched.getMetrics().cacheHits, 1);
  nowMs += 600; // 过期
  assert.equal(await sched.runRead({ vault: 'V', command: 'list', args: {}, fn }), 2);
});

test('SC8：useCache:false 绕过缓存与合并（readDocument 用）', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 1000 });
  let calls = 0;
  const fn = async () => { calls += 1; return calls; };
  assert.equal(await sched.runRead({ vault: 'V', command: 'read', args: { p: 'a' }, fn, useCache: false }), 1);
  assert.equal(await sched.runRead({ vault: 'V', command: 'read', args: { p: 'a' }, fn, useCache: false }), 2);
  assert.equal(sched.getMetrics().cacheHits, 0);
});

test('SC9：不同 Vault 的同名请求不共享缓存', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 1000 });
  let calls = 0;
  const fn = async () => { calls += 1; return calls; };
  await sched.runRead({ vault: 'A', command: 'list', args: {}, fn });
  await sched.runRead({ vault: 'B', command: 'list', args: {}, fn });
  assert.equal(calls, 2);
});

// ===========================================================================
// 写入串行与缓存失效
// ===========================================================================

test('SC10：同一 Vault 写入严格串行', async () => {
  const sched = createObsidianRequestScheduler();
  let active = 0; let peak = 0;
  const order = [];
  const jobs = [1, 2, 3].map((i) => sched.runWrite({
    vault: 'V', command: 'createDocument',
    fn: async () => {
      active += 1; peak = Math.max(peak, active);
      order.push(`start-${i}`);
      await sleep(15);
      order.push(`end-${i}`);
      active -= 1;
      return i;
    },
  }));
  await Promise.all(jobs);
  assert.equal(peak, 1, '同一 Vault 写入必须串行');
  assert.equal(order.length, 6);
  // 序列必须是 end-k 紧接 start-(k+1)：不能出现「start 之后还没 end 就 start 下一个」
  for (let i = 0; i < 6; i += 2) {
    assert.ok(order[i].startsWith('start-'), `第 ${i} 项应是 start，实际 ${order[i]}`);
    assert.ok(order[i + 1].startsWith('end-'), `第 ${i + 1} 项应是 end，实际 ${order[i + 1]}`);
    assert.equal(order[i].slice(6), order[i + 1].slice(4), 'start/end 必须属于同一任务且相邻');
  }
});

test('SC11：写入后失效该 Vault 的读缓存', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 60_000 });
  let listCalls = 0;
  const listFn = async () => { listCalls += 1; return { n: listCalls }; };
  const a = await sched.runRead({ vault: 'V', command: 'listFiles', args: {}, fn: listFn });
  assert.equal(a.n, 1);

  await sched.runWrite({ vault: 'V', command: 'createDocument', fn: async () => 'ok' });
  const b = await sched.runRead({ vault: 'V', command: 'listFiles', args: {}, fn: listFn });
  assert.equal(listCalls, 2, '写入后必须重新读取');
  assert.equal(b.n, 2);
});

test('SC12：写入只失效该 Vault，不影响其他 Vault 缓存', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 60_000 });
  let callsA = 0; let callsB = 0;
  await sched.runRead({ vault: 'A', command: 'list', args: {}, fn: async () => { callsA += 1; } });
  await sched.runRead({ vault: 'B', command: 'list', args: {}, fn: async () => { callsB += 1; } });
  await sched.runWrite({ vault: 'A', command: 'createDocument', fn: async () => {} });
  await sched.runRead({ vault: 'A', command: 'list', args: {}, fn: async () => { callsA += 1; } });
  await sched.runRead({ vault: 'B', command: 'list', args: {}, fn: async () => { callsB += 1; } });
  assert.equal(callsA, 2, 'A 应重新读取');
  assert.equal(callsB, 1, 'B 仍命中缓存');
});

test('SC13：写入失败也失效缓存（保持一致）', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 60_000 });
  let calls = 0;
  await sched.runRead({ vault: 'V', command: 'list', args: {}, fn: async () => { calls += 1; } });
  await assert.rejects(() => sched.runWrite({
    vault: 'V', command: 'createDocument', fn: async () => { throw new Error('boom'); },
  }));
  await sched.runRead({ vault: 'V', command: 'list', args: {}, fn: async () => { calls += 1; } });
  assert.equal(calls, 2);
});

// ===========================================================================
// 错误、取消、指标
// ===========================================================================

test('SC14：失败不写缓存；指标计数正确', async () => {
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 60_000 });
  await assert.rejects(() => sched.runRead({
    vault: 'V', command: 'search', args: { q: 'x' },
    fn: async () => { const e = new Error('timeout'); e.code = 'OBSIDIAN_CLI_TIMEOUT'; throw e; },
  }));
  const m = sched.getMetrics();
  assert.equal(m.failed, 1);
  assert.equal(m.timedOut, 1);
  assert.equal(m.cacheEntries, 0, '失败结果不得进入缓存');
});

test('SC15：AbortSignal 取消排队中的请求', async () => {
  const sched = createObsidianRequestScheduler({ readConcurrencyPerVault: 1 });
  const blocker = sched.runRead({
    vault: 'V', command: 'x', args: {}, useCache: false,
    fn: async () => { await sleep(30); return 'first'; },
  });
  const ac = new AbortController();
  const queued = sched.runRead({
    vault: 'V', command: 'y', args: {}, useCache: false, signal: ac.signal,
    fn: async () => 'second',
  });
  ac.abort();
  await assert.rejects(() => queued, (e) => e.code === SCHEDULER_ERROR.ABORTED);
  assert.equal(await blocker, 'first');
});

test('SC16：指标快照含全部约定字段且不含正文', async () => {
  const sched = createObsidianRequestScheduler();
  await sched.runRead({ vault: 'V', command: 'search', args: {}, fn: async () => 'secret content' });
  await sched.runRead({ vault: 'V', command: 'search', args: {}, fn: async () => 'secret content' });
  const m = sched.getMetrics();
  for (const key of ['requested', 'executed', 'succeeded', 'failed', 'timedOut',
    'cacheHits', 'coalesced', 'avgMs', 'p95Ms', 'cacheEntries', 'perVault', 'perCommand']) {
    assert.ok(key in m, `指标缺少 ${key}`);
  }
  assert.equal(m.requested, 2);
  assert.equal(m.succeeded, 1);
  assert.equal(m.cacheHits, 1);
  assert.ok(m.perVault.V.count >= 1);
  assert.equal(JSON.stringify(m).includes('secret content'), false, '指标不得包含正文');
});

test('SC17：resetMetrics 归零', async () => {
  const sched = createObsidianRequestScheduler();
  await sched.runRead({ vault: 'V', command: 'x', args: {}, fn: async () => 1 });
  sched.resetMetrics();
  const m = sched.getMetrics();
  assert.equal(m.requested, 0);
  assert.equal(m.succeeded, 0);
});

// ===========================================================================
// 与 Adapter 的集成（合成 CLI）
// ===========================================================================

function makeAdapter() {
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: {
      '欢迎.md': '# 欢迎\n[[项目A]]',
      '03-Projects/项目A.md': '---\ntags: project\n---\n# 项目A',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const raw = createObsidianCliAdapter({ runner: fake.createRunner() });
  return { vault, fake, raw };
}

test('SC18：scheduled adapter 复用缓存，减少真实 CLI 调用', async () => {
  const { raw, fake } = makeAdapter();
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 60_000 });
  const adapter = createScheduledAdapter(raw, sched);

  await adapter.listFiles({ vault: 'Demo Vault' });
  await adapter.listFiles({ vault: 'Demo Vault' });
  await adapter.listTags({ vault: 'Demo Vault' });
  await adapter.listTags({ vault: 'Demo Vault' });

  const listCalls = fake.calledCommands().filter((c) => c === 'files').length;
  const tagCalls = fake.calledCommands().filter((c) => c === 'tags').length;
  assert.equal(listCalls, 1, 'listFiles 重复调用应命中缓存');
  assert.equal(tagCalls, 1, 'listTags 重复调用应命中缓存');
  assert.equal(sched.getMetrics().cacheHits >= 2, true);
});

test('SC19：scheduled adapter 不缓存 readDocument（CAS 必须实时）', async () => {
  const { raw, fake } = makeAdapter();
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 60_000 });
  const adapter = createScheduledAdapter(raw, sched);

  await adapter.readDocument({ vault: 'Demo Vault', path: '欢迎.md' });
  await adapter.readDocument({ vault: 'Demo Vault', path: '欢迎.md' });
  const readCalls = fake.calledCommands().filter((c) => c === 'read').length;
  assert.equal(readCalls, 2, 'readDocument 必须每次真读');
});

test('SC20：scheduled adapter 写入后使列表缓存失效', async () => {
  const { raw, fake } = makeAdapter();
  const sched = createObsidianRequestScheduler({ cacheTtlMs: 60_000 });
  const adapter = createScheduledAdapter(raw, sched);

  const before = await adapter.listFiles({ vault: 'Demo Vault' });
  await adapter.createDocument({
    vault: 'Demo Vault', path: '98-Agent-Drafts/new.md', content: '# x',
  });
  const after = await adapter.listFiles({ vault: 'Demo Vault' });
  assert.ok(after.length > before.length, '写入后列表应反映新文件');
  // files 调用：1 次初始列表 + 1 次 create 内部查重（documentExists）+ 1 次写后重读。
  // 关键不是次数，而是「写后那次真的重新读了」（不是缓存命中）。
  const listCalls = fake.calledCommands().filter((c) => c === 'files').length;
  assert.ok(listCalls >= 3, `写后必须重新读，实际 files 调用 ${listCalls} 次`);

  // 再读一次应在缓存里（写后重建的新缓存），不再新增 CLI 调用
  const again = await adapter.listFiles({ vault: 'Demo Vault' });
  assert.equal(again.length, after.length);
  assert.equal(fake.calledCommands().filter((c) => c === 'files').length, listCalls);
});

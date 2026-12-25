import test from 'node:test';
import assert from 'node:assert/strict';
import { createUsageLedger, estimateTokensConservative } from '../../src/runtime/model/usage-ledger.mjs';

const budget = { maxModelRequests: 2, maxInputTokens: 100, maxOutputTokens: 100, maxTotalTokens: 200, maxWallClockMs: 60000, maxOutputBytes: 1000, maxArtifactBytes: 1000, maxToolInvocations: 2, maxConcurrentRuns: 1 };

test('UL1：并发竞争最后一个请求预算只允许一个预留', () => {
  const ledger = createUsageLedger({ budget: { ...budget, maxModelRequests: 1 }, startedAt: 0, now: () => 1 });
  const results = [];
  for (let i = 0; i < 10; i += 1) {
    try { results.push(ledger.reserve({ requestId: `r${i}`, inputTokens: 1, maxOutputTokens: 1 })); }
    catch (e) { results.push(e); }
  }
  assert.equal(results.filter((r) => !(r instanceof Error)).length, 1);
  assert.equal(ledger.status().usedModelRequests, 1);
});

test('UL2：Token 预留并发不能穿透总预算', () => {
  const ledger = createUsageLedger({ budget: { ...budget, maxModelRequests: 10, maxInputTokens: 4, maxOutputTokens: 4, maxTotalTokens: 8 }, startedAt: 0, now: () => 1 });
  let ok = 0;
  for (let i = 0; i < 5; i += 1) {
    try { ledger.reserve({ requestId: `t${i}`, inputTokens: 4, maxOutputTokens: 4 }); ok += 1; } catch { /* expected */ }
  }
  assert.equal(ok, 1);
});

test('UL3：失败仍计入请求数；UNKNOWN 保守计入 Token', () => {
  const ledger = createUsageLedger({ budget, startedAt: 0, now: () => 1 });
  ledger.reserve({ requestId: 'a', inputTokens: 5, maxOutputTokens: 7 });
  ledger.fail('a', { unknown: true });
  const s = ledger.status();
  assert.equal(s.usedModelRequests, 1);
  assert.equal(s.unknownRequests, 1);
  assert.equal(s.usedInputTokens, 5);
  assert.equal(s.usedOutputTokens, 7);
});

test('UL4：重复 requestId 幂等；snapshot 可恢复', () => {
  const ledger = createUsageLedger({ budget, startedAt: 0, now: () => 1 });
  ledger.reserve({ requestId: 'a', inputTokens: 5, maxOutputTokens: 7 });
  ledger.settle('a', { inputTokens: 5, outputTokens: 7, totalTokens: 12 });
  assert.equal(ledger.settle('a', { inputTokens: 999, outputTokens: 999, totalTokens: 1998 }).replay, true);
  const restored = createUsageLedger({ budget, snapshot: ledger.snapshot(), startedAt: 0, now: () => 1 });
  assert.equal(restored.status().usedInputTokens, 5);
  assert.equal(restored.status().usedModelRequests, 1);
});

test('UL5：Deadline 到期后拒绝新预留', () => {
  let clock = 0;
  const ledger = createUsageLedger({ budget: { ...budget, maxWallClockMs: 10 }, startedAt: 0, now: () => clock });
  clock = 11;
  assert.throws(() => ledger.reserve({ requestId: 'late', inputTokens: 1, maxOutputTokens: 1 }), /Deadline/);
});

test('UL6：Token 估算按 UTF-8 字节而非统一字符', () => {
  assert.equal(estimateTokensConservative('中文中文'), 4); // 12 bytes / 3
  assert.ok(estimateTokensConservative('中'.repeat(100)) > estimateTokensConservative('a'.repeat(100)));
});

test('UL7：非法 Budget 全部拒绝', () => {
  const base = { maxModelRequests: 2, maxInputTokens: 100, maxOutputTokens: 100, maxTotalTokens: 200, maxWallClockMs: 60000, maxOutputBytes: 1000, maxArtifactBytes: 1000, maxToolInvocations: 2, maxConcurrentRuns: 1 };
  for (const bad of [
    { ...base, maxModelRequests: NaN }, { ...base, maxInputTokens: Infinity },
    { ...base, maxOutputTokens: -1 }, { ...base, maxTotalTokens: 1.5 },
    { ...base, maxWallClockMs: '1000' }, { ...base, maxInputTokens: 150, maxOutputTokens: 100, maxTotalTokens: 200 },
    { ...base, maxConcurrentRuns: 0 },
  ]) {
    assert.throws(() => createUsageLedger({ budget: bad }), /Budget 非法/);
  }
});

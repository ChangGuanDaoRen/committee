import test from 'node:test';
import assert from 'node:assert/strict';
import { computeEngineBundle, ENGINE_FILES } from '../../src/runtime/adapters/controlled-worker/engine-bundle.mjs';

test('EB1：Engine Bundle 有版本、来源、文件 Hash 与 License Manifest', () => {
  const b = computeEngineBundle();
  assert.equal(b.engineId, 'controlled-worker-engine');
  assert.equal(b.engineVersion, '1.1.0');
  assert.equal(b.engineKind, 'deterministic-fixture');
  assert.match(b.bundleHash, /^[0-9a-f]{64}$/);
  assert.ok(ENGINE_FILES.every((f) => b.files[f] && /^[0-9a-f]{64}$/.test(b.files[f])));
  assert.ok(b.license);
});

test('EB2：明确标记真实 my-agent 引擎未接入', () => {
  const b = computeEngineBundle();
  assert.equal(b.realMyAgentEngineIntegrated, false);
  assert.match(b.note, /my-agent/);
});

test('EB3：Bundle 不含凭据或用户数据字段', () => {
  const b = computeEngineBundle();
  const text = JSON.stringify(b);
  assert.doesNotMatch(text, /apiKey|password|token|cookie|session|\.env/i);
});

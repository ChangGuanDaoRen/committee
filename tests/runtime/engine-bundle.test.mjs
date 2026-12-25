import test from 'node:test';
import assert from 'node:assert/strict';
import { computeEngineBundle, ENGINE_FILES } from '../../src/runtime/adapters/controlled-worker/engine-bundle.mjs';

test('EB1：Engine Bundle 有版本、来源、文件 Hash 与能力声明', () => {
  const b = computeEngineBundle();
  assert.equal(b.engineId, 'committee-native-agent-engine');
  assert.equal(b.engineVersion, '1.0.0');
  assert.equal(b.engineKind, 'committee_native');
  assert.match(b.bundleHash, /^[0-9a-f]{64}$/);
  assert.ok(ENGINE_FILES.every((f) => b.files[f] && /^[0-9a-f]{64}$/.test(b.files[f])));
  assert.equal(b.missingFiles, 0);
  assert.ok(b.capabilities.includes('multi_turn_agent_loop'));
});

test('EB2：旧 Agent Runtime 已退役，无外部 Runtime 依赖', () => {
  const b = computeEngineBundle();
  assert.equal(b.legacyRuntimeIntegrated, false);
  assert.deepEqual(b.externalRuntimeDependencies, []);
  assert.doesNotMatch(JSON.stringify(b.files), /my-agent|adapters\/my-agent/);
});

test('EB3：Bundle 不含凭据或用户数据字段', () => {
  const b = computeEngineBundle();
  const text = JSON.stringify(b);
  assert.doesNotMatch(text, /apiKey|password|secret|cookie|\.env|BEGIN PRIVATE KEY/i);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installAgentEngine } from '../../src/runtime/adapters/controlled-worker/engine-install.mjs';

test('EB4：Installer 只复制白名单文件并校验目标 Hash', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = installAgentEngine({ workspace: dir });
  assert.equal(r.installed, true);
  assert.ok(r.files.length > 10);
  assert.equal(r.installedHash, computeEngineBundle().agentFilesHash);
  assert.ok(fs.existsSync(path.join(dir, 'agent-engine', 'engine', 'agent-loop.mjs')));
  fs.writeFileSync(path.join(dir, 'agent-engine', 'extra.mjs'), 'evil');
  assert.throws(() => installAgentEngine({ workspace: dir }), /清单外文件/);
});

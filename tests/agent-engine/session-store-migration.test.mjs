// POC-12.9：Agent Session Store schema v3 → v4（provider_id）兼容迁移，不覆盖历史数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAgentSessionStore } from '../../src/agent-engine/index.mjs';

test('SSM1：旧 schema 缺 provider_id 列时显式迁移补列，历史 Model Turn 保留且 provider 为 null', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-migrate-'));
  const file = path.join(dir, 'agent.db');
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const store = openAgentSessionStore({ file });
  const now = new Date().toISOString();
  store.upsertModelTurn({ requestId: 'req-old', sessionId: 's-old', runId: 'r-old', turn: 1, state: 'settled', providerId: 'p1', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  store.close();

  // 模拟旧库：去掉 provider_id 列（v3 形态）
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE agent_model_turn DROP COLUMN provider_id');
  const colsBefore = raw.prepare('PRAGMA table_info(agent_model_turn)').all().map((r) => r.name);
  assert.equal(colsBefore.includes('provider_id'), false);
  raw.close();

  const migrated = openAgentSessionStore({ file });
  t.after(() => { try { migrated.close(); } catch {} });
  const colsAfter = migrated.__rawDatabaseForTests.prepare('PRAGMA table_info(agent_model_turn)').all().map((r) => r.name);
  assert.equal(colsAfter.includes('provider_id'), true);
  const row = migrated.getModelTurn('req-old');
  assert.equal(row.requestId, 'req-old');
  assert.equal(row.providerId, null, '历史记录缺 provider 事实保持 null，不伪造');
  assert.deepEqual(row.usage, { inputTokens: 1, outputTokens: 1, totalTokens: 2 });
});

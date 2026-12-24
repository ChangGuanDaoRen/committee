// Controlled Worker Engine Bundle（POC-12.1）。
//
// 明确区分：
//   - Controlled Worker Engine：本项目自有的确定性多轮循环（Fixture）；
//   - my-agent Agent Loop：旧项目 C:\tools\my-agent 的真实引擎，本轮未接入。
// 不把前者写成后者。Engine Bundle 只允许白名单文件，不含 .env / 凭据 / Session。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
export const ENGINE_BUNDLE_VERSION = 1;
export const ENGINE_FILES = Object.freeze([
  'src/runtime/adapters/controlled-worker/worker-entry.mjs',
  'src/runtime/adapters/controlled-worker/controlled-worker-adapter.mjs',
  'src/runtime/bridge/bridge-client.mjs',
  'src/runtime/bridge/protocol.mjs',
]);

export function computeEngineBundle({ root = ROOT, files = ENGINE_FILES } = {}) {
  const entries = {};
  for (const rel of files) {
    const full = path.join(root, rel);
    entries[rel] = fs.existsSync(full)
      ? crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') : null;
  }
  const hash = crypto.createHash('sha256').update(JSON.stringify({ version: ENGINE_BUNDLE_VERSION, entries })).digest('hex');
  return {
    engineId: 'controlled-worker-engine',
    engineVersion: '1.1.0',
    engineKind: 'deterministic-fixture',
    sourceRepository: 'ChangGuanDaoRen/committee',
    sourceCommit: process.env.COMMITTEE_SOURCE_COMMIT ?? 'working-tree',
    license: 'Repository license (see LICENSE)',
    bundleVersion: ENGINE_BUNDLE_VERSION,
    bundleHash: hash,
    files: entries,
    realMyAgentEngineIntegrated: false,
    note: 'Controlled Worker 多轮循环是本项目 Fixture；真实 my-agent Agent Loop 未接入（旧项目只读）。',
  };
}

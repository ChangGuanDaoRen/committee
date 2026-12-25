// 执行链构建指纹（POC-12.1）。
//
// 只覆盖「影响受控执行安全边界」的源码；文件清单、相对路径和 SHA-256 固定，
// 任何关键文件改变都会让旧 Sandbox/Runtime 证据失效（stale）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_FILES } from '../adapters/controlled-worker/engine-bundle.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

export const EXECUTION_BUILD_MANIFEST_VERSION = 1;

export const EXECUTION_BUILD_FILES = Object.freeze([
  'src/runtime/sandbox/windows/native-launcher/sandbox-launcher.c',
  'src/runtime/sandbox/windows/native-launcher/isolation-probe.c',
  'src/runtime/sandbox/windows/native-launcher/isolation-test-parent.c',
  'src/runtime/sandbox/providers/windows-appcontainer-sandbox-provider.mjs',
  'src/runtime/sandbox/windows/sandbox-evidence.mjs',
  'src/runtime/sandbox/windows/windows-sandbox-status.mjs',
  'src/runtime/sandbox/windows/verify-worker-token.mjs',
  'src/runtime/sandbox/windows/native-launcher/verify-worker-token.c',
  'src/runtime/sandbox/windows/runtime-integration-evidence.mjs',
  'src/runtime/adapters/controlled-worker/controlled-worker-adapter.mjs',
  'src/runtime/adapters/controlled-worker/worker-entry.mjs',
  'src/runtime/bridge/bridge-client.mjs',
  'src/runtime/bridge/protocol.mjs',
  'src/runtime/model/model-broker.mjs',
  'src/runtime/model/provider-registry.mjs',
  'src/runtime/model/fake-model-provider.mjs',
  'src/runtime/model/openai-compatible-provider.mjs',
  'src/runtime/model/usage-ledger.mjs',
  'src/runtime/execution/run-execution-control.mjs',
  'src/runtime/execution/runtime-supervisor.mjs',
  'src/runtime/runtime-service.mjs',
  'src/runtime/artifact-store.mjs',
  'src/runtime/sandbox/sandbox-contract.mjs',
  'src/runtime/sandbox/sandbox-policy.mjs',
  'src/runtime/runtime-policy-gate.mjs',
  'src/gateway/tool-gateway.mjs',
  'src/gateway/tool-registry.mjs',
  'src/gateway/knowledge-tools.mjs',
  'src/authorization/action-catalog.mjs',
  'src/authorization/policy-evaluator.mjs',
  'src/authorization/knowledge-policy-gate.mjs',
  'src/knowledge/work/work-service.mjs',
  'src/knowledge/work/work-store.mjs',
  'src/runtime/model/usage-ledger-store.mjs',
  'src/runtime/adapters/controlled-worker/engine-bundle.mjs',
  'src/runtime/adapters/controlled-worker/engine-install.mjs',
  'src/runtime/sandbox/providers/process-sandbox-provider.mjs',
  'src/agent-engine/index.mjs',
  ...ENGINE_FILES,
]);

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function computeExecutionBuildManifest({ root = ROOT, files = EXECUTION_BUILD_FILES } = {}) {
  const entries = {};
  for (const rel of files) {
    const full = path.join(root, rel);
    entries[rel] = fs.existsSync(full) ? sha256File(full) : null;
  }
  const canonical = JSON.stringify({ version: EXECUTION_BUILD_MANIFEST_VERSION, files: entries });
  return {
    version: EXECUTION_BUILD_MANIFEST_VERSION,
    hash: crypto.createHash('sha256').update(canonical).digest('hex'),
    files: entries,
  };
}

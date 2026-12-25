// Committee Native Agent Engine Bundle（POC-12.3）。
//
// Engine Bundle = Committee 自有的 Agent Engine 白名单源码 + Worker 载体。
// 不含任何外部旧 Runtime 项目的路径、代码或依赖。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
export const ENGINE_BUNDLE_VERSION = 2;
export const ENGINE_FILES = Object.freeze([
  'src/agent-engine/index.mjs',
  'src/agent-engine/engine/agent-engine.mjs',
  'src/agent-engine/engine/agent-loop.mjs',
  'src/agent-engine/engine/turn-controller.mjs',
  'src/agent-engine/engine/execution-state-machine.mjs',
  'src/agent-engine/engine/engine-registry.mjs',
  'src/agent-engine/context/context-builder.mjs',
  'src/agent-engine/context/context-budget.mjs',
  'src/agent-engine/context/conversation-assembler.mjs',
  'src/agent-engine/model/model-client.mjs',
  'src/agent-engine/model/model-response-normalizer.mjs',
  'src/agent-engine/model/structured-output-parser.mjs',
  'src/agent-engine/tools/agent-tool-registry.mjs',
  'src/agent-engine/tools/tool-call-validator.mjs',
  'src/agent-engine/tools/tool-result-normalizer.mjs',
  'src/agent-engine/sessions/agent-session.mjs',
  'src/agent-engine/sessions/agent-session-store.mjs',
  'src/agent-engine/sessions/checkpoint-manager.mjs',
  'src/agent-engine/prompts/system-policy.mjs',
  'src/agent-engine/prompts/prompt-composer.mjs',
  'src/agent-engine/contracts/engine-contracts.mjs',
  'src/agent-engine/contracts/canonical-json.mjs',
  'src/agent-engine/contracts/engine-errors.mjs',
  'src/runtime/adapters/controlled-worker/worker-entry.mjs',
  'src/runtime/adapters/controlled-worker/controlled-worker-adapter.mjs',
  'src/runtime/adapters/controlled-worker/engine-install.mjs',
  'src/runtime/bridge/bridge-client.mjs',
  'src/runtime/bridge/protocol.mjs',
]);

export function computeEngineBundle({ root = ROOT, files = ENGINE_FILES } = {}) {
  const entries = {};
  let missing = 0;
  for (const rel of files) {
    const full = path.join(root, rel);
    if (fs.existsSync(full)) entries[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    else { entries[rel] = null; missing += 1; }
  }
  const agentEntries = Object.fromEntries(Object.entries(entries).filter(([rel]) => rel.startsWith('src/agent-engine/')));
  const sortedAgentEntries = Object.fromEntries(Object.keys(agentEntries).sort().map((k) => [k, agentEntries[k]]));
  const agentFilesHash = crypto.createHash('sha256').update(JSON.stringify({ version: ENGINE_BUNDLE_VERSION, entries: sortedAgentEntries })).digest('hex');
  const hash = crypto.createHash('sha256').update(JSON.stringify({ version: ENGINE_BUNDLE_VERSION, entries })).digest('hex');
  return {
    engineId: 'committee-native-agent-engine',
    engineVersion: '1.0.0',
    engineKind: 'committee_native',
    protocolVersion: 1,
    bundleVersion: ENGINE_BUNDLE_VERSION,
    bundleHash: hash,
    agentFilesHash,
    files: entries,
    missingFiles: missing,
    externalRuntimeDependencies: [],
    legacyRuntimeIntegrated: false,
    capabilities: ['multi_turn_agent_loop', 'tool_calls', 'context_builder', 'session', 'checkpoint', 'budget', 'cancellation'],
    modelClientContractVersion: '1.0.0',
    toolGatewayContractVersion: '1.0.0',
    sessionSchemaVersion: 2,
    checkpointSchemaVersion: 2,
    createdAt: new Date().toISOString(),
    note: 'Committee Native Agent Engine：Committee 自有代码，不依赖外部旧 Runtime。',
  };
}

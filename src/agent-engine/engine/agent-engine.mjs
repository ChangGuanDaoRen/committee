// Committee Native Agent Engine 门面：Engine 与 Runtime 解耦。
import { createAgentLoop } from './agent-loop.mjs';
import { createContextBuilder } from '../context/context-builder.mjs';
import { createAgentToolRegistry } from '../tools/agent-tool-registry.mjs';
import { ENGINE_PROTOCOL_VERSION } from '../contracts/engine-contracts.mjs';

export const NATIVE_ENGINE_ID = 'committee-native-agent-engine';
export const NATIVE_ENGINE_VERSION = '1.0.0';

export function createAgentEngine({
  modelClient, toolInvoker, tools = [], limits = {}, onEvent = () => {}, checkpoint = async () => {},
  engineBuildHash = null, contextBudget = {}, now = () => Date.now(), toolReconcile = null,
} = {}) {
  const toolRegistry = createAgentToolRegistry({ tools });
  const contextBuilder = createContextBuilder({ budget: contextBudget, now });
  const loop = createAgentLoop({
    modelClient, toolInvoker, contextBuilder, toolRegistry, limits, now, onEvent, checkpoint, toolReconcile,
  });

  return Object.freeze({
    engineId: NATIVE_ENGINE_ID,
    engineVersion: NATIVE_ENGINE_VERSION,
    engineKind: 'committee_native',
    protocolVersion: ENGINE_PROTOCOL_VERSION,
    toolRegistry,
    contextBuilder,
    async run(input) {
      return loop.run({ ...input, engineBuildHash: input?.engineBuildHash ?? engineBuildHash });
    },
  });
}

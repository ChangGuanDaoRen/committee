#!/usr/bin/env node
import { computeEngineBundle } from '../src/runtime/adapters/controlled-worker/engine-bundle.mjs';
const b = computeEngineBundle();
console.log('Agent Engine 状态\n');
console.log(`  Engine                 ${b.engineId} ${b.engineVersion}`);
console.log(`  Kind                   ${b.engineKind}`);
console.log(`  Bundle hash            ${b.bundleHash}`);
console.log(`  Real my-agent engine   ${b.realMyAgentEngineIntegrated ? 'integrated' : 'NOT_INTEGRATED（not_verified）'}`);
console.log(`  Note                   ${b.note}`);

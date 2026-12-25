#!/usr/bin/env node
import { computeEngineBundle } from '../src/runtime/adapters/controlled-worker/engine-bundle.mjs';
const b = computeEngineBundle();
console.log('Committee Native Agent Engine 状态\n');
console.log(`  Engine                 ${b.engineId} ${b.engineVersion}`);
console.log(`  Kind                   ${b.engineKind}`);
console.log(`  Protocol               ${b.protocolVersion}`);
console.log(`  Bundle hash            ${b.bundleHash}`);
console.log(`  Files                  ${Object.keys(b.files).length}`);
console.log(`  Missing files          ${b.missingFiles}`);
console.log(`  External Runtime deps  ${b.externalRuntimeDependencies.length === 0 ? 'none' : b.externalRuntimeDependencies.join(', ')}`);
console.log(`  Legacy Runtime         ${b.legacyRuntimeIntegrated ? 'integrated' : 'NOT_INTEGRATED（retired）'}`);
console.log(`  Capabilities           ${b.capabilities.join(', ')}`);
console.log(`  Note                   ${b.note}`);
if (b.missingFiles > 0) process.exitCode = 1;

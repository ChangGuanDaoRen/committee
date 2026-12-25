#!/usr/bin/env node
// Runtime 状态（POC-12）：Sandbox 组件证据 + Runtime 接入证据 + Provider。
import { probeWindowsSandbox } from '../src/runtime/sandbox/windows/windows-sandbox-status.mjs';
import { loadRuntimeIntegration } from '../src/runtime/sandbox/windows/runtime-integration-evidence.mjs';
import { computeEngineBundle } from '../src/runtime/adapters/controlled-worker/engine-bundle.mjs';

const sandbox = probeWindowsSandbox();
const integration = loadRuntimeIntegration();
const engine = computeEngineBundle();
console.log('Runtime 状态\n');
console.log(`  平台                     ${sandbox.platform}`);
console.log(`  Sandbox 组件 readiness   ${sandbox.readiness}（${sandbox.counts.pass} pass / ${sandbox.counts.fail} fail / ${sandbox.counts.unknown} unknown）`);
console.log(`  Runtime 接入证据         ${integration.status}${integration.reason ? `（${integration.reason}）` : ''}`);
if (integration.doc) {
  console.log(`  最近 Run                 ${integration.doc.runId}`);
  console.log(`  AppContainer Token       ${integration.doc.tokenVerified ? 'verified' : 'not verified'}`);
  console.log(`  Job Object               ${integration.doc.jobVerified ? 'verified' : 'not verified'}`);
  console.log(`  Network                  ${integration.doc.networkMode}`);
  console.log(`  Worker Token 独立验证     ${integration.doc.workerTokenVerified === true ? 'verified' : `NOT VERIFIED（${integration.doc.independentVerificationReason ?? 'launcher-reported'}）`}`);
  console.log(`  Job 归属独立验证          ${integration.doc.jobMembershipVerified === true ? 'verified' : 'NOT VERIFIED（launcher-reported only）'}`);
  console.log(`  Evidence 验证级别         ${integration.doc.verificationLevel ?? 'unknown'}`);
}
console.log(`  Agent Engine             ${engine.engineId} ${engine.engineVersion}（${engine.engineKind}）`);
console.log(`  Legacy Runtime           ${engine.legacyRuntimeIntegrated ? 'integrated' : 'retired / not integrated'}`);
console.log(`  External Runtime deps    ${engine.externalRuntimeDependencies.length === 0 ? 'none' : engine.externalRuntimeDependencies.join(', ')}`);
console.log(`  Build Manifest Hash      ${integration.doc?.buildManifestHash ?? '—'}`);
console.log('  说明：组件级 verified 不等于生产 Runtime 已接入；生产就绪仍为 not_ready。');

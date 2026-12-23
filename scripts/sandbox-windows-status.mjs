#!/usr/bin/env node
// Windows 原生隔离状态（POC-11）。只读探测，不安装、不改系统配置。
import { probeWindowsSandbox, UNVERIFIED_CRITERIA } from '../src/runtime/sandbox/windows/windows-sandbox-status.mjs';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const probe = probeWindowsSandbox();

if (jsonOut) { console.log(JSON.stringify(probe, null, 2)); process.exit(0); }

console.log('Windows 原生执行隔离（AppContainer 预研）\n');
console.log(`  平台           ${probe.platform}`);
console.log(`  构建号         ${probe.build ?? '—'}`);
console.log(`  工具链         ${probe.toolchain?.available ? `${probe.toolchain.name} (${probe.toolchain.target})` : '不可用'}`);
console.log(`  AppContainer 头 ${probe.headers?.appContainerHeaders ? '可用' : '不可用'}`);
console.log(`  PoC 源码       ${probe.pocSourcePresent ? '存在' : '缺失'}`);
console.log(`  readiness      ${probe.readiness}`);
console.log('');
console.log('  已实测判据：');
for (const [k, v] of Object.entries(probe.verifiedCriteria ?? {})) {
  console.log(`    ${v ? 'PASS' : 'FAIL'}  ${k}`);
}
console.log('');
console.log(`  未验证判据（${UNVERIFIED_CRITERIA.length}）：`);
for (const c of UNVERIFIED_CRITERIA) console.log(`    UNKNOWN  ${c}`);
console.log('');
console.log(`说明：${probe.note ?? ''}`);
console.log('结论：未达到 verified 之前，不开放真实 Shell / MCP / 网络工具。');

#!/usr/bin/env node
// Windows 原生隔离状态（POC-11.2）。只读：读取真实测试证据，不安装、不改系统配置。
import {
  probeWindowsSandbox, isNativeSandboxVerified,
  SANDBOX_CRITERIA, SANDBOX_CRITERION_LABELS,
} from '../src/runtime/sandbox/windows/windows-sandbox-status.mjs';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const probe = probeWindowsSandbox();

if (jsonOut) { console.log(JSON.stringify(probe, null, 2)); process.exit(0); }

console.log('Windows 原生执行隔离（AppContainer，POC-11.2）\n');
console.log(`  平台             ${probe.platform}`);
console.log(`  构建号           ${probe.build ?? '—'}`);
console.log(`  工具链           ${probe.toolchain?.available ? `${probe.toolchain.name} (${probe.toolchain.target})` : '不可用'}`);
console.log(`  AppContainer 头  ${probe.headers?.appContainerHeaders ? '可用' : '不可用'}`);
console.log(`  PoC 源码         ${probe.pocSourcePresent ? '存在' : '缺失'}`);
console.log(`  证据状态         ${probe.evidence?.status ?? '—'}${probe.evidence?.meta?.reason ? `（${probe.evidence.meta.reason}）` : ''}`);
if (probe.evidence?.status === 'valid') {
  console.log(`  证据时间         ${probe.evidence.meta.generatedAt}（${probe.evidence.meta.ageDays.toFixed(1)} 天前）`);
  console.log(`  编译器           ${probe.evidence.meta.compiler ?? '—'}`);
}
console.log(`  readiness        ${probe.readiness}`);
console.log('');
console.log('  判据：');
for (const name of SANDBOX_CRITERIA) {
  const entry = probe.criteria?.[name] ?? { result: 'unknown', detail: '' };
  const mark = entry.result === 'pass' ? 'PASS   ' : (entry.result === 'fail' ? 'FAIL   ' : 'UNKNOWN');
  console.log(`    ${mark} ${SANDBOX_CRITERION_LABELS[name]}  —  ${entry.detail}`);
}
console.log('');
console.log(`  汇总：pass=${probe.counts?.pass ?? 0} fail=${probe.counts?.fail ?? 0} unknown=${probe.counts?.unknown ?? 0}`);
console.log(`  说明：${probe.note ?? ''}`);
console.log(`  结论：${isNativeSandboxVerified(probe)
  ? '隔离组件已通过全部 12 项真实测试（仍未接入生产 Runtime）'
  : '未达到 verified：不开放真实 Shell / MCP / 网络工具。'}`);

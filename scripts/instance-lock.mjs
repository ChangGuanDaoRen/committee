#!/usr/bin/env node
// 单实例数据目录锁诊断（POC-10）。
//
// 三个子命令，全部只读或经精确确认：
//   status  （默认）只读观察：状态、PID、心跳、是否需人工恢复
//   inspect 只读详情：含锁记录字段（不含绝对路径）
//   recover 人工恢复：必须 --confirm-instance-id <精确 ID>；
//           PID 仍存活时必须再加 --force（工具不会自动杀进程）
//
// 绝不自动接管：本工具不猜、不杀、不删无法判断归属的锁。
//
// 用法：
//   node scripts/instance-lock.mjs status --home <dataDir>
//   node scripts/instance-lock.mjs inspect --home <dataDir>
//   node scripts/instance-lock.mjs recover --home <dataDir> --confirm-instance-id <id> [--force]

import fs from 'node:fs';
import path from 'node:path';
import {
  createProcessDataDirLock, INSTANCE_LOCK_STATE, INSTANCE_LOCK_ERROR,
} from '../src/runtime/lock/process-data-dir-lock.mjs';

const args = process.argv.slice(2);
const command = ['status', 'inspect', 'recover'].includes(args[0]) ? args[0] : 'status';
const homeIdx = args.indexOf('--home');
const home = homeIdx >= 0 ? args[homeIdx + 1] : path.join(process.cwd(), 'data');
const confirmIdx = args.indexOf('--confirm-instance-id');
const confirmInstanceId = confirmIdx >= 0 ? args[confirmIdx + 1] : null;
const force = args.includes('--force');

function line(label, value) { console.log(`  ${String(label).padEnd(28)} ${value}`); }

function main() {
  if (!fs.existsSync(home)) {
    console.log(`数据目录不存在：${home}`);
    console.log('（未创建任何东西；本命令只读。）');
    return;
  }
  const lock = createProcessDataDirLock({ dataDir: home });
  const observed = lock.inspect();

  if (command === 'recover') {
    if (confirmInstanceId === null) {
      console.error('恢复必须提供 --confirm-instance-id <ID>');
      console.error(`当前需要确认的 ID：${observed.confirmInstanceId ?? '(none)'}`);
      process.exitCode = 2;
      return;
    }
    const result = lock.recover({ confirmInstanceId, force });
    console.log('实例锁人工恢复');
    line('结果', result.recovered ? '已恢复' : `未恢复（${result.reason}）`);
    if (result.instanceId) line('被清理的实例', result.instanceId);
    const after = lock.inspect();
    line('当前状态', after.state);
    return;
  }

  if (command === 'inspect') {
    console.log('实例锁详情（只读）\n');
    for (const [k, v] of Object.entries(observed)) {
      if (k === 'lockDirPresent') continue;
      line(k, v === null || v === undefined ? '—' : String(v));
    }
    console.log('');
    console.log('说明：dataDirIdentity 是目录路径的 SHA-256 前缀，用于识别同一数据目录；');
    console.log('      它不等于路径本身，也不可逆推出路径。');
    return;
  }

  // status
  console.log('单实例数据目录锁\n');
  line('状态', observed.state);
  line('是否被持有', observed.held ? 'YES' : 'NO');
  line('数据目录标识', observed.dataDirIdentity ?? '—');
  if (observed.instanceId) line('Instance ID', observed.instanceId);
  if (observed.pid !== undefined) {
    line('PID', observed.pid);
    line('PID 存活', observed.pidAlive === null ? '无法判断' : (observed.pidAlive ? 'YES' : 'NO'));
    line('PID 复用风险', observed.pidReuseRisk ? 'YES（心跳过期但 PID 存活）' : 'NO');
  }
  if (observed.heartbeatAgeMs !== undefined && observed.heartbeatAgeMs !== null) {
    line('心跳年龄', `${Math.round(observed.heartbeatAgeMs / 1000)} 秒`);
  }
  line('Lease', observed.leaseMs ? `${observed.leaseMs} ms` : '—');
  line('需人工恢复', observed.needsManualRecovery ? 'YES' : 'NO');
  if (observed.reason) line('原因', observed.reason);

  console.log('');
  if (observed.state === INSTANCE_LOCK_STATE.FREE) {
    console.log('结论：没有活动实例锁，可以启动。');
  } else if (observed.state === INSTANCE_LOCK_STATE.HELD) {
    console.log('结论：正在被活动实例持有。若该实例仍在运行，不要启动第二个。');
  } else if (observed.needsManualRecovery) {
    console.log('结论：需要人工核验。确认该实例确实已不存在后执行：');
    console.log(`  node scripts/instance-lock.mjs recover --home <dir> --confirm-instance-id ${observed.confirmInstanceId}`);
    if (observed.state === INSTANCE_LOCK_STATE.HELD_STALE_HEARTBEAT) {
      console.log('  （该 PID 仍存活：先确认它不是正在运行的实例，再加 --force）');
    }
  }
  console.log('');
  console.log(`错误码参考：${Object.values(INSTANCE_LOCK_ERROR).join(', ')}`);
}

main();

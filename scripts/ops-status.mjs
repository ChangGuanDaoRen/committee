#!/usr/bin/env node
// 运维状态汇总（POC-09）。
//
// 一次性汇总：Runtime / Outbox / Recovery / Sandbox / 完整性 / 安全就绪度。

import fs from 'node:fs';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { createRunRecoveryManager } from '../src/runtime/run-recovery-manager.mjs';
import { createContainerLauncher } from '../src/runtime/adapters/docker-worker/container-launcher.mjs';

const args = process.argv.slice(2);
const homeIdx = args.indexOf('--home');
const home = homeIdx >= 0 ? args[homeIdx + 1] : path.join(process.cwd(), 'data');

function line(label, value) { console.log(`  ${String(label).padEnd(28)} ${value}`); }

async function main() {
  fs.mkdirSync(home, { recursive: true });
  const c = openCommittee({ file: path.join(home, 'org.db'), mode: MODES.TEST_ONLY });
  const internal = c.__internal;

  console.log('Committee Operations Status\n');

  // ---- Runtime ----
  const runs = internal.runStore.listRuns();
  const outbox = internal.runStore.listOutbox();
  const terminal = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown']);
  console.log('Runtime:');
  line('Run 总数', runs.length);
  line('未完成 Run', runs.filter((r) => !terminal.has(r.status)).length);
  line('outcome_unknown', runs.filter((r) => r.status === 'outcome_unknown').length);
  line('Outbox 总数', outbox.length);
  const byState = {};
  for (const o of outbox) byState[o.state] = (byState[o.state] ?? 0) + 1;
  line('Outbox 状态分布', Object.entries(byState).map(([k, v]) => `${k}=${v}`).join(' ') || '—');
  line('过期 Lease', internal.runStore.listExpiredLeases().length);

  // ---- Recovery ----
  const launcher = createContainerLauncher();
  const engine = await launcher.inspectEngine();
  const probeWorker = engine.available
    ? async ({ containerId }) => {
      if (!containerId) return { alive: null, evidence: '无容器 ID' };
      const r = await launcher.isRunning(containerId);
      return { alive: r.running, evidence: r };
    }
    : async () => ({ alive: null, evidence: 'Docker 不可用' });
  const recovery = createRunRecoveryManager({
    runStore: internal.runStore, probeWorker,
  });
  const plan = await recovery.scanAndPlan();
  console.log('\nRecovery:');
  for (const [k, v] of Object.entries(plan.summary)) {
    if (v > 0) line(k, v);
  }
  line('孤儿 Outbox', plan.orphans.length);

  // ---- Sandbox ----
  console.log('\nSandbox:');
  line('Docker 可用', engine.available ? `YES (${engine.engineVersion})` : `NO (${engine.errorKind})`);
  line('Worker 容器化', 'implemented_not_verified');
  if (!engine.available) line('说明', 'DOCKER_INTEGRATION_NOT_RUN');

  // ---- 完整性 ----
  const audit = internal.integrityAudit();
  console.log('\n完整性:');
  line('结论', audit.ok ? '通过' : `发现 ${audit.errorCount} 个错误`);
  line('错误 / 警告', `${audit.errorCount} / ${audit.warnCount}`);
  line('是否修复', audit.repaired ? 'YES（不应发生）' : '否（只报告）');

  // ---- 安全就绪度 ----
  const posture = await c.security.getPosture();
  console.log('\n安全就绪度:');
  line('Readiness', posture.readiness.level);
  line('阻塞项', posture.blockingIssues.length);
  line('Root', c.auth.getRootStatus().status === 'enrolled' ? 'ENROLLED' : 'NOT ENROLLED');
  line('SQLite 加密', c.security.sqliteEncryptionReport().overallStatus);

  c.close();
  console.log('');
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

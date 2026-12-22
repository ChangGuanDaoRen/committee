#!/usr/bin/env node
// Run Recovery 扫描 CLI（POC-09）。
//
// 只读扫描；只有明确安全的动作才会在 --apply 下执行。
//
// 用法：
//   node scripts/recovery-scan.mjs --home <dir> [--apply]

import fs from 'node:fs';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { createRunRecoveryManager, RECOVERY_DECISION } from '../src/runtime/run-recovery-manager.mjs';
import { createContainerLauncher } from '../src/runtime/adapters/docker-worker/container-launcher.mjs';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const homeIdx = args.indexOf('--home');
const home = homeIdx >= 0 ? args[homeIdx + 1] : path.join(process.cwd(), 'data');

const ICON = {
  resume_monitoring: 'OBSERVE',
  mark_outcome_unknown: 'UNKNOWN',
  retry_safe_dispatch: 'RETRY  ',
  require_manual_review: 'MANUAL ',
  terminal_reconciled: 'DONE   ',
};

async function main() {
  fs.mkdirSync(home, { recursive: true });
  const c = openCommittee({ file: path.join(home, 'org.db'), mode: MODES.TEST_ONLY });

  // Worker 探测：用 Docker 检查容器是否存在
  const launcher = createContainerLauncher();
  const engine = await launcher.inspectEngine();
  const probeWorker = engine.available
    ? async ({ containerId }) => {
      if (!containerId) return { alive: null, evidence: '无容器 ID' };
      const r = await launcher.isRunning(containerId);
      return { alive: r.running, evidence: r };
    }
    : async () => ({ alive: null, evidence: 'Docker 不可用，无法探测' });

  const recovery = createRunRecoveryManager({
    runStore: c.__internal.runStore,
    probeWorker,
  });

  const plan = await recovery.scanAndPlan({ apply });

  console.log('Committee Run Recovery 扫描\n');
  console.log(`  扫描时间        ${plan.scannedAt}`);
  console.log(`  未完成 Run      ${plan.activeRunCount}`);
  console.log(`  孤儿 Outbox     ${plan.orphans.length}`);
  console.log('');
  console.log('  决策分布：');
  for (const [k, v] of Object.entries(plan.summary)) {
    if (v > 0) console.log(`    ${k.padEnd(24)} ${v}`);
  }

  if (plan.decisions.length > 0) {
    console.log('\n  逐条：');
    for (const d of plan.decisions) {
      console.log(`    [${ICON[d.decision] ?? d.decision}] ${d.runId}`);
      console.log(`               ${d.reason}`);
    }
  }

  if (plan.orphans.length > 0) {
    console.log('\n  孤儿 Outbox（无对应 Run）：');
    for (const o of plan.orphans) {
      console.log(`    ${o.commandId} → ${o.runId} (${o.state})`);
    }
  }

  if (apply) {
    console.log(`\n  已执行的安全动作：${plan.applied.length}`);
    for (const a of plan.applied) console.log(`    ${a.runId}: ${a.action}`);
  } else {
    console.log('\n  只读模式。加 --apply 才会执行明确安全的动作');
    console.log('  （mark_retryable / outbox_acknowledged / outcome_unknown 标记）。');
  }

  console.log('\n  注意：outcome_unknown 与 require_manual_review 永远不会被自动重试。');

  c.close();
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

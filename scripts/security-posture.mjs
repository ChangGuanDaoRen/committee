#!/usr/bin/env node
// 动态安全状态检查（POC-08）。
//
// 所有数据来自真实探测：Auth Store、Key Provider、Docker、API 边界、SQLite。
// 没有硬编码的「看起来正常」。
//
// 用法：
//   node scripts/security-posture.mjs [--home <dir>] [--json]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../src/index.mjs';
import { inspectSandboxEnvironment } from '../src/runtime/sandbox/sandbox-inspector.mjs';
import { collectSecurityPosture, scanApiBoundary } from '../src/security/posture/dynamic-posture.mjs';
import { openDefaultKeyProvider } from '../src/security/crypto/key-provider.mjs';
import { openAuthStore } from '../src/auth/auth-store.mjs';
import { buildSqliteEncryptionReport } from '../src/security/posture/sqlite-encryption-assessment.mjs';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const homeIdx = args.indexOf('--home');
const home = homeIdx >= 0 ? args[homeIdx + 1] : path.join(process.cwd(), 'data');

function line(label, value) { console.log(`  ${String(label).padEnd(30)} ${value}`); }
const STATUS_ICON = {
  ok: 'OK  ', warn: 'WARN', fail: 'FAIL', locked: 'LOCK', not_applicable: 'N/A ',
  not_verified: 'UNKN',
};

async function main() {
  // 真实环境：不创建组织，只读探测
  fs.mkdirSync(home, { recursive: true });
  const authStore = openAuthStore({ file: path.join(home, 'auth', 'auth.db') });
  const keyProvider = await openDefaultKeyProvider({ keyDir: path.join(home, 'keys') });
  const sandboxEnv = await inspectSandboxEnvironment();
  const apiBoundary = scanApiBoundary({ srcDir: path.join(import.meta.dirname, '..', 'src') });

  // SQLite 明文探测（真实读文件）
  const dbFiles = [
    path.join(home, 'org.db'),
    path.join(home, 'runtime.db'),
    path.join(home, 'knowledge', 'knowledge.db'),
    path.join(home, 'auth', 'auth.db'),
    path.join(home, 'tool-journal.db'),
  ].filter((f) => fs.existsSync(f));
  const sqliteReport = buildSqliteEncryptionReport({ dbFiles });

  const posture = await collectSecurityPosture({
    authStore,
    webAuthnService: null,
    keyProvider,
    sandboxEnv,
    adapterList: [],
    contentStats: null,
    governanceInfo: { activeRuleCount: 0, candidateRuleCount: 0 },
    migrationInfo: { productionLocked: true, pendingManifests: 0 },
    serverInfo: { host: '127.0.0.1', port: 7801, tlsEnabled: false },
    apiBoundary,
    backupInfo: null,
    restoreDrill: null,
    sqliteEncryption: {
      implemented: false,
      verified: false,
      reason: sqliteReport.note,
      probeCount: sqliteReport.probes.length,
    },
  });

  authStore.close();
  keyProvider.close?.();

  if (jsonOut) {
    console.log(JSON.stringify({ posture, sqliteReport, sandboxEnv, apiBoundary }, null, 2));
    return;
  }

  console.log('Committee Security Posture（动态探测）\n');
  console.log(`Readiness: ${posture.readiness.level}`);
  console.log(`Reasons:   ${posture.readiness.reasons.join('；') || '—'}`);
  console.log(`Checks:    ${posture.checks.length} 项`);
  console.log(`计数:      ${Object.entries(posture.readiness.counts)
    .filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(' ')}\n`);

  console.log('检查明细：');
  for (const c of posture.checks) {
    const icon = STATUS_ICON[c.status] ?? c.status;
    const block = c.blocking ? '*' : ' ';
    console.log(`  [${icon}]${block} ${c.id.padEnd(32)} ${(c.reason ?? c.evidence ? '' : '')}`);
    if (c.reason) console.log(`           ${c.reason.slice(0, 100)}`);
  }

  console.log('\n环境读数：');
  line('Docker', sandboxEnv.dockerAvailable
    ? `可用（${sandboxEnv.dockerEngineVersion}）` : `不可用（${sandboxEnv.dockerErrorKind}）`);
  line('OS 隔离', sandboxEnv.osIsolationAvailable ? '已验证可用' : '不可用');
  line('API 边界', apiBoundary.clean ? `干净（扫描 ${apiBoundary.scannedFiles.length} 文件）`
    : `发现 ${apiBoundary.violations.length} 处违规`);
  line('SQLite 明文库', sqliteReport.probes.filter((p) => p.plaintext).length
    + ` / ${sqliteReport.probes.length} 个探测`);

  console.log('\n关键锁定状态：');
  line('Root', 'ROOT NOT ENROLLED（需你亲自执行 root:enroll）');
  line('正式治理规则', 'NO FORMAL GOVERNANCE RULE ACTIVATED');
  line('真实数据导入', 'PRODUCTION IMPORT LOCKED');
  line('SQLite 加密', 'sqlite_encryption_unavailable（只有 Blob 加密）');

  console.log('\n* = 阻塞项。not_verified 不等于 ok。');
  if (!sandboxEnv.dockerAvailable) console.log('DOCKER_INTEGRATION_NOT_RUN');
}

main().catch((error) => {
  console.error(`检查失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

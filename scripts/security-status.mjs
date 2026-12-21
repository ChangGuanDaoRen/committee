#!/usr/bin/env node
// 系统安全状态检查（POC-07）。
//
// 如实报告：认证、Sandbox、加密、治理、迁移、Server、备份。
// 不显示密钥，不显示完整绝对路径。

import { inspectSandboxEnvironment } from '../src/runtime/sandbox/sandbox-inspector.mjs';
import { buildSecurityPosture } from '../src/security/posture/security-posture.mjs';
import { createDefaultKeyProvider } from '../src/security/crypto/key-provider.mjs';

function line(label, value) {
  console.log(`  ${label.padEnd(26)} ${value}`);
}

async function main() {
  console.log('Committee Security Posture\n');

  // Sandbox
  const sandboxEnv = await inspectSandboxEnvironment();

  // Key Provider
  const kp = createDefaultKeyProvider();
  const kpCaps = kp.describeCapabilities();
  const keyProviderInfo = {
    providerId: kpCaps.providerId,
    testOnly: kpCaps.testOnly === true,
    systemProtected: kpCaps.systemProtected === true,
    locked: kpCaps.locked === true,
    reason: kpCaps.reason ?? null,
  };

  const posture = buildSecurityPosture({
    mode: 'production_locked',
    authenticator: { providerId: 'unavailable', testOnly: false },
    rootEnrolled: false,
    passkeyProviderAvailable: false,
    sandboxEnv,
    adapterList: [],
    contentStats: null,
    keyProviderInfo,
    backupEncrypted: false,
    ruleSets: [],
    importExecutorLocked: true,
    pendingManifests: 0,
    bindHost: '127.0.0.1',
    tlsEnabled: false,
    apiBoundaryClean: true,
    unifiedBackupAvailable: false,
  });

  console.log(`Readiness: ${posture.readiness}`);
  console.log(`Reasons:   ${posture.readinessReasons.join('；')}\n`);

  console.log('按分类：');
  for (const [cat, s] of Object.entries(posture.summary)) {
    line(cat, `ok=${s.ok ?? 0} warn=${s.warn ?? 0} fail=${s.fail ?? 0} locked=${s.locked ?? 0}`);
  }

  console.log('\n阻塞项：');
  if (posture.blockingReasons.length === 0) {
    console.log('  （无）');
  } else {
    for (const b of posture.blockingReasons) {
      line(b.id, `[${b.status}] ${b.detail}`);
    }
  }

  console.log('\n关键状态：');
  line('Root', 'ROOT NOT ENROLLED');
  line('Sandbox', sandboxEnv.verdict);
  line('Key Provider', `${keyProviderInfo.providerId}${keyProviderInfo.locked ? '（locked）' : ''}`);
  line('SQLite 加密', '未加密（只有 Blob 加密）');
  line('正式治理规则', 'NO FORMAL GOVERNANCE RULE ACTIVATED');
  line('Import Executor', 'LOCKED');
  line('TLS', '未启用（仅 loopback 明文）');

  console.log(`\n${posture.disclaimer}`);
  console.log('\nDOCKER_INTEGRATION_NOT_RUN' + (sandboxEnv.dockerAvailable ? '' : '（Docker 不可用）'));
}

main().catch((error) => {
  console.error(`检查失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

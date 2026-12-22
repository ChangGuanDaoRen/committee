#!/usr/bin/env node
// Docker 隔离验证 CLI（POC-08）。
//
// 用法：
//   node scripts/docker-verify.mjs [--image <name@sha256:...>]
//
// 本机无 Docker 时报告 DOCKER_INTEGRATION_NOT_RUN，并说明如何准备镜像。
// **不自动拉取任何镜像。**

import { createDockerSandboxProvider } from '../src/runtime/sandbox/providers/docker-sandbox-provider.mjs';
import { CHECK_RESULT, VERIFICATION_ITEMS } from '../src/runtime/sandbox/sandbox-verifier.mjs';

const args = process.argv.slice(2);
const idx = args.indexOf('--image');
const image = idx >= 0 ? args[idx + 1] : null;

const ICON = {
  ok: 'OK  ', fail: 'FAIL', unknown: 'UNKN', skipped: 'SKIP',
};

async function main() {
  const provider = createDockerSandboxProvider();
  const host = await provider.inspectHost();

  console.log('Docker Sandbox 隔离验证\n');
  console.log(`  Engine          ${host.available ? `可用（${host.engineVersion}）` : `不可用（${host.errorKind}）`}`);
  console.log(`  镜像            ${image ?? '（未指定）'}`);
  console.log('');

  if (!host.available) {
    console.log('  DOCKER_INTEGRATION_NOT_RUN');
    console.log('');
    console.log('  本机没有可用的 Docker Engine，无法验证 OS 级隔离。');
    console.log('  生产 Runtime 因此 fail-closed（不会退化为本机进程）。');
    console.log('');
    console.log('  人工准备步骤（需要你自己执行，本工具不会自动安装或拉取）：');
    console.log('    1. 安装 Docker Desktop 或 Docker Engine');
    console.log('    2. docker pull alpine:3');
    console.log('    3. docker inspect --format \'{{index .RepoDigests 0}}\' alpine:3');
    console.log('    4. node scripts/docker-verify.mjs --image <上面输出的完整 digest>');
    process.exitCode = 0;
    return;
  }

  const result = await provider.verifyIsolation({ image });
  console.log(`  结论            ${result.verdict}`);
  console.log(`  verified        ${result.verified}`);
  console.log(`  osIsolated      ${result.osIsolated}`);
  console.log(`  计数            ${JSON.stringify(result.counts)}`);
  console.log('');
  console.log('  逐项：');
  for (const item of VERIFICATION_ITEMS) {
    const c = result.checks[item];
    if (!c) { console.log(`    [SKIP] ${item}`); continue; }
    console.log(`    [${ICON[c.result] ?? c.result}] ${item.padEnd(18)} ${c.detail ?? ''}`);
  }
  if (!result.verified) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

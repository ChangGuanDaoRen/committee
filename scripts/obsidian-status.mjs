#!/usr/bin/env node
// Obsidian CLI 状态与能力（POC-10）。
//
// 只读：探测本机官方 CLI（version / help / vaults），不启动应用、不改配置、
// 不写任何 Vault。输出不含宿主机绝对路径。
//
// 用法：
//   node scripts/obsidian-status.mjs [--json]
//   node scripts/obsidian-status.mjs --vaults
//   node scripts/obsidian-status.mjs --capabilities

import { createObsidianCliAdapter } from '../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const showVaults = args.includes('--vaults');
const showCapabilities = args.includes('--capabilities');

function line(label, value) {
  console.log(`  ${String(label).padEnd(32)} ${value}`);
}

async function main() {
  const adapter = createObsidianCliAdapter();

  const status = await adapter.getStatus();

  if (showVaults) {
    const vaults = await adapter.listVaults();
    if (jsonOut) { console.log(JSON.stringify(vaults, null, 2)); return; }
    console.log('Obsidian CLI 已知 Vault（名称，不含路径）\n');
    if (vaults.length === 0) console.log('  （无）');
    for (const v of vaults) console.log(`  - ${v.name}`);
    console.log('');
    console.log('注意：这些 Vault 尚未自动注册为 Committee 知识来源。');
    console.log('注册需要显式配置（sourceId + vaultName + 能力声明），不会自动扫描。');
    return;
  }

  if (showCapabilities) {
    const probe = await adapter.capabilities.probe();
    if (jsonOut) { console.log(JSON.stringify({ ...probe, commands: undefined }, null, 2)); return; }
    console.log('Obsidian CLI 能力探测（依据实际 help 输出）\n');
    line('状态', probe.state);
    line('CLI 版本', probe.version?.cliVersion ?? '—');
    line('安装器版本', probe.version?.installerVersion ?? '—');
    line('命令总数', probe.commandCount);
    line('Vault 列表可读', probe.vaultsReadable ? 'YES' : 'NO');
    line('Vault 数', probe.vaultCount ?? '—');
    console.log('');
    console.log('  必需命令支持：');
    for (const [cmd, ok] of Object.entries(probe.commandSupport)) {
      console.log(`    ${ok ? 'OK  ' : 'MISS'} ${cmd}`);
    }
    if (probe.missingRequired.length > 0) {
      console.log(`\n  缺少必需命令：${probe.missingRequired.join(', ')}`);
    }
    console.log('');
    console.log(`  CLI 实际存在但本系统**禁止**的命令（${probe.forbiddenCommandsPresent.length} 个）：`);
    console.log(`    ${probe.forbiddenCommandsPresent.join(', ')}`);
    return;
  }

  if (jsonOut) { console.log(JSON.stringify(status, null, 2)); return; }

  console.log('Obsidian CLI 状态\n');
  line('状态', status.state);
  line('探测时间', status.probedAt);
  line('CLI 版本', status.cliVersion ?? '—');
  line('安装器版本', status.installerVersion ?? '—');
  line('命令总数', status.commandCount);
  line('Vault 列表可读', status.vaultsReadable ? 'YES' : 'NO');
  line('Vault 数', status.vaultCount ?? '—');
  line('缺少必需命令', status.missingRequired.length ? status.missingRequired.join(', ') : '无');
  line('禁止命令（CLI 侧存在）', `${status.forbiddenCommandsPresent.length} 个（本系统一律禁止）`);

  console.log('');
  if (status.state === 'ready') {
    console.log('结论：CLI 可用。注意「可用」不等于「已注册为知识来源」。');
  } else if (status.state === 'obsidian_cli_unavailable') {
    console.log('结论：OBSIDIAN_CLI_UNAVAILABLE（未找到官方 CLI 或无法启动）。');
    console.log('本系统不会退化到文件系统读写。');
  } else if (status.state === 'obsidian_app_unavailable') {
    console.log('结论：OBSIDIAN_APP_UNAVAILABLE（CLI 存在但 Obsidian 桌面应用未就绪）。');
  } else {
    console.log(`结论：${status.state}（缺少必需命令，拒绝用于自动化）。`);
  }
  console.log('');
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

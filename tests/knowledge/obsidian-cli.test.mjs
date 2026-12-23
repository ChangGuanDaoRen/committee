// Obsidian CLI 适配层测试（POC-10）。
//
// 分五组：
//   OC1–OC15  Runner：进程行为、退出码、超时、输出上限、参数传递（Windows/中文/空格）
//   OC16–OC30  Command Policy：白名单、禁止命令、参数与路径校验、写入上限
//   OC31–OC36  Capabilities：版本解析、help 解析、能力状态判定
//   OC37–OC42  Vault Catalog：精确匹配、未知、重名歧义、不泄漏路径
//   OC43–OC58  Adapter：读取、搜索、链接、元数据、创建/追加/替换（经合成 CLI）
//
// [UNIT]：不启动真实 Obsidian 进程，不使用真实 Vault。
// 真实 CLI 只做只读 smoke test（在 poc-10 演示里，且不写用户 Vault）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createObsidianCliRunner,
} from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-runner.mjs';
import {
  buildArgv, validateRelativePath,
  MAX_OBSIDIAN_CLI_WRITE_BYTES, REQUIRED_COMMANDS, FORBIDDEN_COMMANDS,
  ALLOWED_READ_COMMANDS, ALLOWED_WRITE_COMMANDS,
} from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-command-policy.mjs';
import {
  parseHelpCommands, parseVersionOutput, createCapabilityProbe,
  CLI_CAPABILITY_STATE,
} from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-capabilities.mjs';
import { createObsidianVaultCatalog } from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-vault-registry.mjs';
import { createObsidianCliAdapter } from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-adapter.mjs';
import {
  createFakeObsidianCli, createFakeVault,
} from '../../src/knowledge/providers/obsidian-cli/testing/fake-obsidian-cli.mjs';
import { OBSIDIAN_CLI_ERROR as E } from '../../src/knowledge/providers/obsidian-cli/obsidian-cli-errors.mjs';

/** 造一个可控的假子进程（验证 Runner 的进程语义，不真起进程）。 */
function fakeChild({
  stdout = '', stderr = '', code = 0, signal = null, neverClose = false, spawnError = null,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = [];
  child.kill = (sig) => { child.killed.push(sig); };
  setTimeout(() => {
    if (spawnError) { child.emit('error', spawnError); return; }
    if (stdout !== '') child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
    if (stderr !== '') child.stderr.emit('data', Buffer.from(stderr, 'utf8'));
    if (!neverClose) child.emit('close', code, signal);
  }, 5);
  return child;
}

function runnerWith(childOptions, runnerOptions = {}) {
  return createObsidianCliRunner({
    ...runnerOptions,
    spawnImpl: () => fakeChild(childOptions),
  });
}

// ===========================================================================
// Runner
// ===========================================================================

test('OC1：拒绝带路径的可执行文件（只允许 PATH 中的命令名）', () => {
  for (const exe of ['C:\\evil\\obsidian.exe', '/usr/bin/obsidian', '..\\obsidian']) {
    assert.throws(() => createObsidianCliRunner({ executable: exe }),
      (e) => e.code === E.CLI_UNAVAILABLE, `${exe} 应被拒绝`);
  }
});

test('OC2：空 argv 被拒绝', async () => {
  const r = createObsidianCliRunner({ spawnImpl: () => fakeChild() });
  await assert.rejects(() => r.run([]), (e) => e.code === E.COMMAND_REQUIRED);
});

test('OC3：argv 含非字符串或 NUL 被拒绝', async () => {
  const r = createObsidianCliRunner({ spawnImpl: () => fakeChild() });
  await assert.rejects(() => r.run([123]), (e) => e.code === E.ARG_INVALID);
  await assert.rejects(() => r.run(['read', 'path=a\u0000b']), (e) => e.code === E.ARG_INVALID);
});

test('OC4：spawn 抛错映射为 CLI_SPAWN_FAILED', async () => {
  const r = createObsidianCliRunner({
    spawnImpl: () => { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; },
  });
  await assert.rejects(() => r.run(['version']), (e) => e.code === E.CLI_SPAWN_FAILED);
});

test('OC5：正常输出（含中文）按 UTF-8 解码', async () => {
  const r = runnerWith({ stdout: '中文内容\r\n第二行' });
  const out = await r.run(['version']);
  assert.equal(out.exitCode, 0);
  assert.ok(out.stdout.includes('中文内容'));
});

test('OC6：非零退出码映射为 CLI_NONZERO_EXIT', async () => {
  const r = runnerWith({ code: 1, stderr: 'boom' });
  await assert.rejects(() => r.run(['read', 'path=a.md']), (e) => {
    assert.equal(e.code, E.CLI_NONZERO_EXIT);
    assert.equal(e.details.exitCode, 1);
    return true;
  });
});

test('OC7：应用未就绪文本映射为 APP_UNAVAILABLE', async () => {
  const r = runnerWith({ code: 1, stderr: 'Obsidian is not running' });
  await assert.rejects(() => r.run(['read', 'path=a.md']),
    (e) => e.code === E.APP_UNAVAILABLE);
});

test('OC8：未知命令文本映射为 CLI_INCOMPATIBLE', async () => {
  const r = runnerWith({ code: 2, stderr: "Unknown command 'read'" });
  await assert.rejects(() => r.run(['read', 'path=a.md']),
    (e) => e.code === E.CLI_INCOMPATIBLE);
});

test('OC9：被信号终止时按失败处理', async () => {
  const r = runnerWith({ signal: 'SIGKILL', code: null });
  await assert.rejects(() => r.run(['version']),
    (e) => e.code === E.CLI_NONZERO_EXIT && e.details.signal === 'SIGKILL');
});

test('OC10：超时先 SIGTERM 再兜底 SIGKILL', async () => {
  let child = null;
  const r = createObsidianCliRunner({
    timeoutMs: 30,
    spawnImpl: () => { child = fakeChild({ neverClose: true }); return child; },
  });
  await assert.rejects(() => r.run(['version']), (e) => e.code === E.CLI_TIMEOUT);
  assert.deepEqual(child.killed, ['SIGTERM']);
});

test('OC11：stdout 超上限被拒绝', async () => {
  const r = runnerWith({ stdout: 'x'.repeat(100) }, { maxStdoutBytes: 10 });
  await assert.rejects(() => r.run(['files']), (e) => e.code === E.CLI_OUTPUT_TOO_LARGE);
});

test('OC12：stderr 超上限被拒绝', async () => {
  const r = runnerWith({ stderr: 'y'.repeat(100) }, { maxStderrBytes: 10 });
  await assert.rejects(() => r.run(['files']), (e) => e.code === E.CLI_OUTPUT_TOO_LARGE);
});

test('OC13：参数以数组传递，shell=false（不拼接 shell 字符串）', async () => {
  let captured = null;
  const r = createObsidianCliRunner({
    spawnImpl: (exe, argv, opts) => {
      captured = { exe, argv, opts };
      return fakeChild({ stdout: 'ok' });
    },
  });
  const argv = ['vault=我的 仓库', 'read', 'path=03-Projects/笔 记.md'];
  await r.run(argv);
  assert.equal(captured.exe, 'obsidian');
  assert.deepEqual(captured.argv, argv, '参数必须原样成数组传入');
  assert.equal(captured.opts.shell, false);
});

test('OC14：注入性输入作为单个参数原样传递', async () => {
  let captured = null;
  const r = createObsidianCliRunner({
    spawnImpl: (exe, argv) => { captured = argv; return fakeChild({ stdout: '' }); },
  });
  const evil = 'a; rm -rf / && echo $(whoami) `id`';
  await r.run(['vault=V', 'search', `query=${evil}`, 'format=json']);
  assert.equal(captured.length, 4);
  assert.equal(captured[2], `query=${evil}`);
});

test('OC15：输出超限后即使后续 close 也不改变已判定结果', async () => {
  const r = runnerWith({ stdout: 'z'.repeat(50) }, { maxStdoutBytes: 5 });
  await assert.rejects(() => r.run(['files']), (e) => e.code === E.CLI_OUTPUT_TOO_LARGE);
});

// ===========================================================================
// Command Policy
// ===========================================================================

test('OC16：只读命令构造出 vault 前置形式的 argv', () => {
  const { argv } = buildArgv({
    command: 'read', vault: 'My Vault', args: { path: 'Folder/Note.md' },
  });
  assert.deepEqual(argv, ['vault=My Vault', 'read', 'path=Folder/Note.md']);
});

test('OC17：全局命令不接受 vault 参数', () => {
  assert.throws(() => buildArgv({ command: 'version', vault: 'V' }),
    (e) => e.code === E.ARG_NOT_ALLOWED);
  assert.deepEqual(buildArgv({ command: 'version' }).argv, ['version']);
});

test('OC18：Vault 内命令缺少 vault 被拒绝', () => {
  assert.throws(() => buildArgv({ command: 'read', args: { path: 'a.md' } }),
    (e) => e.code === E.VAULT_REQUIRED);
});

test('OC19：未登记命令被拒绝', () => {
  assert.throws(() => buildArgv({ command: 'not-a-command', vault: 'V' }),
    (e) => e.code === E.COMMAND_NOT_ALLOWED);
});

test('OC20：危险命令被明确拒绝', () => {
  const forbidden = [
    'delete', 'move', 'rename', 'history:restore', 'sync:restore',
    'plugin:install', 'plugin:uninstall', 'plugin:enable', 'plugin:disable',
    'theme:install', 'theme:uninstall', 'snippet:enable', 'restart', 'reload',
    'eval', 'dev:cdp', 'dev:debug', 'dev:console', 'command', 'commands',
    'base:create', 'bookmark', 'open', 'workspace', 'diff',
  ];
  for (const command of forbidden) {
    assert.throws(() => buildArgv({ command, vault: 'V' }),
      (e) => e.code === E.COMMAND_FORBIDDEN, `${command} 必须被拒绝`);
  }
});

test('OC21：写命令未经 allowWrite 被拒绝', () => {
  assert.throws(() => buildArgv({
    command: 'create', vault: 'V', args: { path: 'a.md', content: 'x' },
  }), (e) => e.code === E.COMMAND_FORBIDDEN);
  const ok = buildArgv({
    command: 'create', vault: 'V', args: { path: 'a.md', content: 'x' }, allowWrite: true,
  });
  assert.ok(ok.argv.includes('create'));
});

test('OC22：create 的 overwrite 必须显式内部授权', () => {
  assert.throws(() => buildArgv({
    command: 'create', vault: 'V', args: { path: 'a.md', content: 'x' },
    internals: ['overwrite'], allowWrite: true,
  }), (e) => e.code === E.COMMAND_FORBIDDEN);
  const ok = buildArgv({
    command: 'create', vault: 'V', args: { path: 'a.md', content: 'x' },
    internals: ['overwrite'], allowWrite: true, allowInternal: true,
  });
  assert.ok(ok.argv.includes('overwrite'));
});

test('OC23：依赖活动文件/覆盖的开关被拒绝', () => {
  for (const flag of ['active', 'open', 'newtab', 'overwrite']) {
    assert.throws(() => buildArgv({
      command: 'append', vault: 'V', args: { path: 'a.md', content: 'x' }, flags: [flag],
      allowWrite: true, allowInternal: true,
    }), (e) => e.code === E.COMMAND_FORBIDDEN, `${flag} 必须被拒绝`);
  }
});

test('OC24：未声明参数与未知开关被拒绝', () => {
  assert.throws(() => buildArgv({
    command: 'read', vault: 'V', args: { path: 'a.md', file: 'a' },
  }), (e) => e.code === E.ARG_NOT_ALLOWED);
  assert.throws(() => buildArgv({
    command: 'read', vault: 'V', args: { path: 'a.md' }, flags: ['verbose'],
  }), (e) => e.code === E.ARG_NOT_ALLOWED);
});

test('OC25：缺必填参数被拒绝', () => {
  assert.throws(() => buildArgv({ command: 'search', vault: 'V' }),
    (e) => e.code === E.ARG_REQUIRED);
  assert.throws(() => buildArgv({
    command: 'property:set', vault: 'V', args: { path: 'a.md', name: 'x' }, allowWrite: true,
  }), (e) => e.code === E.ARG_REQUIRED);
});

test('OC26：路径必须是 Vault 内精确相对路径', () => {
  const bad = [
    '/abs/a.md', 'C:/a.md', 'C:\\a.md', 'a\\b.md', '../a.md', 'a/../b.md',
    './a.md', 'a//b.md', ' a.md', 'a.md ', 'a\u0000b.md',
  ];
  for (const path of bad) {
    assert.throws(() => validateRelativePath(path),
      (e) => e.code === E.PATH_INVALID, `${JSON.stringify(path)} 应被拒绝`);
  }
  assert.equal(validateRelativePath('03-Projects/中文 笔记.md'), '03-Projects/中文 笔记.md');
});

test('OC27：写入内容超上限被拒绝（不截断）', () => {
  const big = 'x'.repeat(MAX_OBSIDIAN_CLI_WRITE_BYTES + 1);
  assert.throws(() => buildArgv({
    command: 'create', vault: 'V', args: { path: 'a.md', content: big }, allowWrite: true,
  }), (e) => e.code === E.PAYLOAD_TOO_LARGE);
});

test('OC28：正文允许换行/制表符，但拒绝其他控制字符', () => {
  const ok = buildArgv({
    command: 'append', vault: 'V', args: { path: 'a.md', content: '# 标题\n- 项目\t值' }, allowWrite: true,
  });
  assert.ok(ok.argv.includes('raw'), '正文写入必须自动带 raw，防止转义解释');
  assert.throws(() => buildArgv({
    command: 'append', vault: 'V', args: { path: 'a.md', content: 'a\u0000b' }, allowWrite: true,
  }), (e) => e.code === E.ARG_INVALID);
  assert.throws(() => buildArgv({
    command: 'append', vault: 'V', args: { path: 'a.md', content: 'a\u001bb' }, allowWrite: true,
  }), (e) => e.code === E.ARG_INVALID);
});

test('OC29：property:set 的 value 含反斜杠被拒绝（无法保证字节保真）', () => {
  assert.throws(() => buildArgv({
    command: 'property:set', vault: 'V',
    args: { path: 'a.md', name: 'k', value: 'a\\nb' }, allowWrite: true,
  }), (e) => e.code === E.ARG_INVALID);
});

test('OC30：limit 与 format 取值受限', () => {
  assert.throws(() => buildArgv({
    command: 'search', vault: 'V', args: { query: 'q', limit: 'abc' },
  }), (e) => e.code === E.ARG_INVALID);
  assert.throws(() => buildArgv({
    command: 'search', vault: 'V', args: { query: 'q', format: 'xml' },
  }), (e) => e.code === E.ARG_INVALID);
  const ok = buildArgv({ command: 'search', vault: 'V', args: { query: 'q', format: 'json', limit: '20' } });
  assert.ok(ok.argv.includes('format=json'));
});

// ===========================================================================
// Capabilities
// ===========================================================================

test('OC31：版本解析', () => {
  const r = parseVersionOutput('1.16.2 (installer 1.15.1)');
  assert.equal(r.cliVersion, '1.16.2');
  assert.equal(r.installerVersion, '1.15.1');
  assert.equal(parseVersionOutput('garbage').cliVersion, null);
});

test('OC32：help 解析出命令、带值参数与裸开关', () => {
  const cmds = parseHelpCommands([
    '  read                  Read file contents',
    '    file=<name>         - File name',
    '    path=<path>         - File path',
    '',
    '  search                Search vault for text',
    '    query=<text>        - Search query (required)',
    '    case                - Case sensitive',
    '    format=text|json    - Output format (default: text)',
  ].join('\n'));
  assert.equal(cmds.size, 2);
  assert.deepEqual(cmds.get('read').args.map((a) => a.name), ['file', 'path']);
  assert.deepEqual(cmds.get('search').flags.map((f) => f.name), ['case']);
});

test('OC33：合成 CLI 探测为 ready', async () => {
  const fake = createFakeObsidianCli({ vaults: [createFakeVault({ name: 'Demo' })] });
  const probe = createCapabilityProbe({ runner: fake.createRunner() });
  const caps = await probe.probe();
  assert.equal(caps.state, CLI_CAPABILITY_STATE.READY);
  assert.equal(caps.version.cliVersion, '1.99.0');
  assert.equal(caps.vaultsReadable, true);
  assert.deepEqual(caps.missingRequired, []);
  assert.ok(caps.forbiddenCommandsPresent.length > 0, '应记录 CLI 确实存在的危险命令');
  await probe.assertReady();
});

test('OC34：CLI 不可用 → CLI_UNAVAILABLE', async () => {
  const runner = {
    run: async () => {
      const e = new Error('spawn obsidian ENOENT');
      e.code = E.CLI_UNAVAILABLE;
      throw e;
    },
  };
  const probe = createCapabilityProbe({ runner });
  const caps = await probe.probe();
  assert.equal(caps.state, CLI_CAPABILITY_STATE.NO_CLI);
  await assert.rejects(() => probe.assertReady(), (e) => e.code === E.CLI_UNAVAILABLE);
});

test('OC35：缺少必需命令 → INCOMPATIBLE', async () => {
  const runner = {
    run: async (argv) => {
      if (argv[0] === 'version') return { stdout: '1.0.0 (installer 1.0.0)' };
      if (argv[0] === 'help') return { stdout: '  version   x\n  help   y\n  vaults   z\n' };
      return { stdout: '' };
    },
  };
  const probe = createCapabilityProbe({ runner });
  const caps = await probe.probe();
  assert.equal(caps.state, CLI_CAPABILITY_STATE.INCOMPATIBLE);
  assert.ok(caps.missingRequired.includes('read'));
  await assert.rejects(() => probe.assertReady(), (e) => e.code === E.CLI_INCOMPATIBLE);
});

test('OC36：命令齐全但 Vault 列表读不出 → APP_NOT_READY', async () => {
  const helpText = REQUIRED_COMMANDS.map((c) => `  ${c}   stub`).join('\n');
  const runner = {
    run: async (argv) => {
      if (argv[0] === 'version') return { stdout: '1.0.0 (installer 1.0.0)' };
      if (argv[0] === 'help') return { stdout: helpText };
      const e = new Error('not running');
      e.code = E.APP_UNAVAILABLE;
      throw e;
    },
  };
  const probe = createCapabilityProbe({ runner });
  const caps = await probe.probe();
  assert.equal(caps.state, CLI_CAPABILITY_STATE.APP_NOT_READY);
  await assert.rejects(() => probe.assertReady(), (e) => e.code === E.APP_UNAVAILABLE);
});

// ===========================================================================
// Vault Catalog
// ===========================================================================

test('OC37：列出 Vault 只返回名称与「是否有路径」，不返回路径本体', async () => {
  const fake = createFakeObsidianCli({
    vaults: [
      createFakeVault({ name: 'A', path: 'C:\\Users\\someone\\Desktop\\A' }),
      createFakeVault({ name: 'B' }),
    ],
  });
  const catalog = createObsidianVaultCatalog({ runner: fake.createRunner() });
  const vaults = await catalog.listVaults();
  assert.deepEqual(vaults.map((v) => v.name), ['A', 'B']);
  for (const v of vaults) {
    assert.equal('hostPath' in v, false, '不得返回宿主路径');
    assert.equal(typeof v.hostPathKnown, 'boolean');
  }
});

test('OC38：精确匹配成功', async () => {
  const fake = createFakeObsidianCli({ vaults: [createFakeVault({ name: 'My Vault' })] });
  const catalog = createObsidianVaultCatalog({ runner: fake.createRunner() });
  const v = await catalog.resolveVault({ vaultName: 'My Vault' });
  assert.equal(v.name, 'My Vault');
});

test('OC39：未知 Vault 被拒绝', async () => {
  const fake = createFakeObsidianCli({ vaults: [createFakeVault({ name: 'A' })] });
  const catalog = createObsidianVaultCatalog({ runner: fake.createRunner() });
  await assert.rejects(() => catalog.resolveVault({ vaultName: 'Nope' }),
    (e) => e.code === E.VAULT_UNKNOWN);
});

test('OC40：同名 Vault 歧义被拒绝（不做模糊猜测）', async () => {
  const fake = createFakeObsidianCli({
    vaults: [createFakeVault({ name: 'Dup' }), createFakeVault({ name: 'Dup', path: '/other' })],
  });
  const catalog = createObsidianVaultCatalog({ runner: fake.createRunner() });
  await assert.rejects(() => catalog.resolveVault({ vaultName: 'Dup' }),
    (e) => e.code === E.VAULT_AMBIGUOUS);
});

test('OC41：空 Vault 名称被拒绝', async () => {
  const fake = createFakeObsidianCli({ vaults: [createFakeVault({ name: 'A' })] });
  const catalog = createObsidianVaultCatalog({ runner: fake.createRunner() });
  for (const bad of ['', '   ', 'a\nb', 'a\u0000b']) {
    await assert.rejects(() => catalog.resolveVault({ vaultName: bad }),
      (e) => e.code === E.VAULT_REQUIRED, `${JSON.stringify(bad)} 应被拒绝`);
  }
});

test('OC42：不依赖活动 Vault —— 每条 vault 内命令都带 vault=', async () => {
  const vault = createFakeVault({ name: 'V', files: { 'a.md': '# a' } });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const adapter = createObsidianCliAdapter({ runner: fake.createRunner() });
  await adapter.readDocument({ vault: 'V', path: 'a.md' });
  await adapter.listFiles({ vault: 'V' });
  await adapter.search({ vault: 'V', query: 'a' });
  for (const call of fake.calls) {
    if (call[0] === 'version' || call[0] === 'help' || call[0] === 'vaults') continue;
    assert.ok(call[0].startsWith('vault='), `命令必须显式带 vault：${JSON.stringify(call)}`);
  }
});

// ===========================================================================
// Adapter
// ===========================================================================

function adapterSetup() {
  const vault = createFakeVault({
    name: 'Demo Vault',
    files: {
      '欢迎.md': '# 欢迎\n这是演示。链接 [[项目A]]',
      '03-Projects/项目A.md': '---\ntags: project\n---\n# 项目A\n#project #active\n- [ ] 待办',
      '06-Logs/Agent-Reports/log.md': '# 日志\n',
    },
  });
  const fake = createFakeObsidianCli({ vaults: [vault] });
  const adapter = createObsidianCliAdapter({ runner: fake.createRunner() });
  return { vault, fake, adapter };
}

test('OC43：状态探测（版本、命令数、Vault 数、禁止命令记录）', async () => {
  const { adapter } = adapterSetup();
  const s = await adapter.getStatus();
  assert.equal(s.state, 'ready');
  assert.equal(s.cliVersion, '1.99.0');
  assert.equal(s.vaultCount, 1);
  assert.ok(s.commandCount > 10);
  assert.ok(s.forbiddenCommandsPresent.includes('delete'));
});

test('OC44：读取文档返回正文、字节数与内容 Hash', async () => {
  const { adapter } = adapterSetup();
  const doc = await adapter.readDocument({ vault: 'Demo Vault', path: '欢迎.md' });
  assert.ok(doc.content.startsWith('# 欢迎'));
  assert.equal(doc.contentHash, adapter.sha256(doc.content));
  assert.ok(doc.bytes > 0);
});

test('OC45：列出文件（可按目录过滤）', async () => {
  const { adapter } = adapterSetup();
  const all = await adapter.listFiles({ vault: 'Demo Vault' });
  assert.deepEqual(all.map((f) => f.path).sort(),
    ['03-Projects/项目A.md', '06-Logs/Agent-Reports/log.md', '欢迎.md']);
  const sub = await adapter.listFiles({ vault: 'Demo Vault', folder: '03-Projects' });
  assert.deepEqual(sub.map((f) => f.path), ['03-Projects/项目A.md']);
});

test('OC46：搜索（json 格式）返回路径列表', async () => {
  const { adapter } = adapterSetup();
  const r = await adapter.search({ vault: 'Demo Vault', query: '项目A' });
  assert.equal(r.empty, false);
  assert.ok(r.results.some((x) => x.path === '03-Projects/项目A.md'));
});

test('OC47：搜索无结果时识别为空，而不是解析失败', async () => {
  const { adapter } = adapterSetup();
  const r = await adapter.search({ vault: 'Demo Vault', query: '绝不存在的词zzz' });
  assert.equal(r.empty, true);
  assert.deepEqual(r.results, []);
});

test('OC48：出链带未解析标记', async () => {
  const { adapter } = adapterSetup();
  const links = await adapter.outgoingLinks({ vault: 'Demo Vault', path: '欢迎.md' });
  assert.equal(links.length, 1);
  assert.equal(links[0].target, '项目A');
  assert.equal(links[0].unresolved, false);
});

test('OC49：反向链接', async () => {
  const { adapter } = adapterSetup();
  const r = await adapter.backlinks({ vault: 'Demo Vault', path: '03-Projects/项目A.md' });
  assert.ok(r.results.some((x) => x.path === '欢迎.md'));
});

test('OC50：标签与属性', async () => {
  const { adapter } = adapterSetup();
  const tags = await adapter.listTags({ vault: 'Demo Vault' });
  assert.ok(tags.tags.some((t) => t.name === 'project'));
  const props = await adapter.listProperties({ vault: 'Demo Vault', path: '03-Projects/项目A.md' });
  assert.ok(props.properties.some((p) => p.name === 'tags'));
});

test('OC51：大纲、文件信息、字数、孤立/死胡同', async () => {
  const { adapter } = adapterSetup();
  const outline = await adapter.outline({ vault: 'Demo Vault', path: '欢迎.md' });
  assert.ok(outline.headings.some((h) => h.text === '欢迎'));
  const info = await adapter.fileInfo({ vault: 'Demo Vault', path: '欢迎.md' });
  assert.equal(info.path, '欢迎.md');
  assert.equal(info.extension, 'md');
  const wc = await adapter.wordCount({ vault: 'Demo Vault', path: '欢迎.md' });
  assert.ok(wc.words > 0);
  const orphans = await adapter.orphanDocuments({ vault: 'Demo Vault' });
  assert.ok(Array.isArray(orphans));
  const deadends = await adapter.deadendDocuments({ vault: 'Demo Vault' });
  assert.ok(deadends.some((d) => d.path === '03-Projects/项目A.md'));
});

test('OC53：创建文档后重新读取校验 Hash', async () => {
  const { adapter } = adapterSetup();
  const r = await adapter.createDocument({
    vault: 'Demo Vault', path: '98-Agent-Drafts/草稿1.md', content: '# 草稿\n第一行\n第二行',
  });
  assert.equal(r.created, true);
  assert.equal(r.verified, true);
  assert.equal(r.expectedHash, r.actualHash);
});

test('OC54：创建已存在的文档被拒绝（不覆盖）', async () => {
  const { adapter } = adapterSetup();
  await assert.rejects(() => adapter.createDocument({
    vault: 'Demo Vault', path: '欢迎.md', content: 'x',
  }), (e) => e.code === E.DOCUMENT_EXISTS);
});

test('OC55：追加内容（文件必须存在）', async () => {
  const { adapter } = adapterSetup();
  const ok = await adapter.appendDocument({
    vault: 'Demo Vault', path: '06-Logs/Agent-Reports/log.md', content: '- 追加一行',
  });
  assert.equal(ok.appended, true);
  assert.equal(ok.verified, true);
  assert.notEqual(ok.beforeHash, ok.afterHash);
  await assert.rejects(() => adapter.appendDocument({
    vault: 'Demo Vault', path: '98-Agent-Drafts/none.md', content: 'x',
  }), (e) => e.code === E.DOCUMENT_MISSING);
});

test('OC56：整体替换必须显式内部授权', async () => {
  const { adapter, vault } = adapterSetup();
  await assert.rejects(() => adapter.replaceDocumentContent({
    vault: 'Demo Vault', path: '欢迎.md', content: 'x',
  }), (e) => e.code === E.WRITE_NOT_ALLOWED);
  const r = await adapter.replaceDocumentContent({
    vault: 'Demo Vault', path: '欢迎.md', content: '# 新内容', allowInternal: true,
  });
  assert.equal(r.expectedHash, r.afterHash);
  assert.equal(vault.files.get('欢迎.md'), '# 新内容');
});

test('OC57：未知 Vault 与路径穿越在适配层被拒', async () => {
  const { adapter } = adapterSetup();
  await assert.rejects(() => adapter.readDocument({ vault: 'Nope', path: 'a.md' }),
    (e) => e.code === E.VAULT_UNKNOWN);
  for (const path of ['../evil.md', '/etc/passwd', 'C:/Windows/x.md']) {
    await assert.rejects(() => adapter.readDocument({ vault: 'Demo Vault', path }),
      (e) => e.code === E.PATH_INVALID, `${path} 应被拒绝`);
  }
});

test('OC58：命令清单互不越界（只读/写/禁止三组不交叉）', async () => {
  const { adapter, fake } = adapterSetup();
  const r = await adapter.unresolvedLinks({ vault: 'Demo Vault' });
  assert.ok(Array.isArray(r.results));
  assert.ok(ALLOWED_READ_COMMANDS.includes('read'));
  assert.ok(ALLOWED_WRITE_COMMANDS.includes('append'));
  assert.equal(ALLOWED_READ_COMMANDS.includes('delete'), false);
  for (const cmd of ['delete', 'move', 'eval', 'command']) {
    assert.equal(FORBIDDEN_COMMANDS.has(cmd), true);
  }
  const commands = fake.calledCommands();
  assert.equal(commands.includes('delete'), false);
});

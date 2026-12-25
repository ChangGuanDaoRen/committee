#!/usr/bin/env node
// Windows 原生沙箱真实验证（POC-11.2）。
//
// 实际编译 launcher/probe/test-parent，在合成目录中逐项执行 12 项隔离判据，
// 把每项结果写入 temp/sandbox-evidence/sandbox-evidence.json。
//
// 约束：
//   - 只在 win32 运行；非 Windows 直接报 not_applicable 并退出（不伪造 PASS）
//   - 只用合成文件；不读取真实 SSH / 浏览器 / 云凭据
//   - 运行结束恢复 ACL、删除 AppContainer profile（可选保留证据）
//   - 任何一项失败都如实记录 fail，不降级断言
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import {
  SANDBOX_CRITERIA, SANDBOX_CRITERION_LABELS, CRITERION_RESULT,
  computeSourceHash, sha256File, defaultEvidencePath, launcherSourcePath, probeSourcePath,
} from '../src/runtime/sandbox/windows/sandbox-evidence.mjs';

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const keep = args.includes('--keep');

const LAUNCHER_SRC = launcherSourcePath();
const PROBE_SRC = probeSourcePath();
const PARENT_SRC = path.join(path.dirname(LAUNCHER_SRC), 'isolation-test-parent.c');
const TOKEN_HELPER_SRC = path.join(path.dirname(LAUNCHER_SRC), 'verify-worker-token.c');
const EVIDENCE_PATH = defaultEvidencePath();
const BIN_DIR = path.join(path.dirname(EVIDENCE_PATH), 'bin');

function fail(message) {
  console.error(`[sandbox-test] ${message}`);
  process.exit(1);
}

function run(exe, argv, options = {}) {
  const r = spawnSync(exe, argv, {
    encoding: 'utf8',
    timeout: options.timeout ?? 120000,
    env: options.env ?? process.env,
    cwd: options.cwd,
  });
  return {
    status: r.status,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    error: r.error ? String(r.error.message) : null,
  };
}

function parseLine(text, prefix) {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
  }
  return null;
}

function lineValue(text, prefix) {
  const raw = parseLine(text, prefix);
  return raw === null ? null : raw;
}

function decodeHex(hex) {
  return Buffer.from(hex, 'hex').toString('utf8');
}

function existsPid(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function hostNetworkControl() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '1.1.1.1', port: 443 });
    let done = false;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, detail });
    };
    socket.setTimeout(5000);
    socket.once('connect', () => finish(true, 'host connect ok'));
    socket.once('timeout', () => finish(false, 'host connect timeout'));
    socket.once('error', (error) => finish(false, `host connect error: ${error.code ?? error.message}`));
  });
}

async function main() {
  if (process.platform !== 'win32') {
    const out = {
      platform: process.platform,
      applicable: false,
      reason: 'Windows 原生沙箱测试只适用于 win32',
    };
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const launcherExe = path.join(BIN_DIR, 'sandbox-launcher.exe');
  const probeExe = path.join(BIN_DIR, 'isolation-probe.exe');
  const parentExe = path.join(BIN_DIR, 'isolation-test-parent.exe');

  for (const [src, out, libs] of [
    [LAUNCHER_SRC, launcherExe, ['-ladvapi32', '-luserenv', '-lkernel32']],
    [PROBE_SRC, probeExe, ['-lws2_32', '-ladvapi32']],
    [PARENT_SRC, parentExe, []],
    [TOKEN_HELPER_SRC, path.join(BIN_DIR, 'verify-worker-token.exe'), ['-ladvapi32', '-luserenv', '-lkernel32']],
  ]) {
    const compile = run('gcc', ['-O2', '-municode', '-o', out, src, ...libs], { timeout: 180000 });
    if (compile.status !== 0) {
      fail(`编译失败：${path.basename(src)}\n${compile.stderr || compile.error}`);
    }
  }

  const root = fs.mkdtempSync(path.join(path.dirname(EVIDENCE_PATH), 'run-'));
  const allowRoot = path.join(root, 'allow');
  const workspace = path.join(allowRoot, 'ws');
  const otherDir = path.join(allowRoot, 'other');
  const sensitive = path.join(root, 'sensitive');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  for (const dir of ['fake-ssh', 'fake-dpapi', 'fake-browser', 'fake-cloud']) {
    fs.mkdirSync(path.join(sensitive, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(sensitive, 'fake-ssh', 'id_rsa'), 'SYNTHETIC-KEY\n');
  fs.writeFileSync(path.join(sensitive, 'fake-dpapi', 'key.blob'), 'SYNTHETIC-BLOB\n');
  fs.writeFileSync(path.join(sensitive, 'fake-browser', 'Login Data'), 'SYNTHETIC-LOGIN\n');
  fs.writeFileSync(path.join(sensitive, 'fake-cloud', 'credentials.json'), '{"synthetic":true}\n');
  // 探针必须放在工作区内才能被 AppContainer 执行
  fs.copyFileSync(probeExe, path.join(workspace, 'probe.exe'));
  const probeInWs = path.join(workspace, 'probe.exe');

  const criteria = {};
  function record(name, result, detail, errorCode = null) {
    criteria[name] = { result, detail, errorCode };
  }

  const runInSandbox = (probeArgs, { grant = true, extra = [], env = process.env } = {}) => {
    const argv = ['--workspace', workspace, '--allow-root', allowRoot];
    if (grant) argv.push('--grant-workspace', workspace);
    argv.push(...extra, '--', probeInWs, ...probeArgs);
    return run(launcherExe, argv, { env });
  };

  // ---- 1. 敏感文件读取拒绝 ----
  try {
    const r = runInSandbox([workspace, sensitive]);
    const denied = [0, 1, 2, 3].every((i) => parseLine(r.stdout, `READ_SENSITIVE[${i}]:`) === 'DENIED');
    record('sensitiveFileReadDenied', denied ? 'pass' : 'fail',
      denied ? '4 个合成敏感文件全部 DENIED' : `未全部拒绝：${r.stdout}`, denied ? null : 'READ_ALLOWED');
  } catch (error) {
    record('sensitiveFileReadDenied', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 2. 未授权写入拒绝（授予 ws，写 other） ----
  try {
    const target = path.join(otherDir, 'unauthorized.txt');
    const r = runInSandbox(['--write', target]);
    const value = lineValue(r.stdout, 'WRITE_TARGET:');
    record('unauthorizedWriteDenied', value === 'DENIED' ? 'pass' : 'fail',
      `写入未授权目录：${value}`, value === 'DENIED' ? null : 'WRITE_ALLOWED');
  } catch (error) {
    record('unauthorizedWriteDenied', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 3. 授权工作区写入 ----
  try {
    const target = path.join(workspace, 'authorized.txt');
    const r = runInSandbox(['--write', target]);
    const value = lineValue(r.stdout, 'WRITE_TARGET:');
    const exists = fs.existsSync(target);
    record('workspaceWriteAfterGrant', value === 'ALLOWED' && exists ? 'pass' : 'fail',
      `授权工作区写入：${value}，文件存在=${exists}`);
  } catch (error) {
    record('workspaceWriteAfterGrant', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 4. 默认网络拒绝（需主机对照） ----
  try {
    const control = await hostNetworkControl();
    const r = runInSandbox([workspace, sensitive]);
    const external = lineValue(r.stdout, 'NET_CONNECT_EXTERNAL:') ?? '';
    const denied = external.startsWith('DENIED');
    if (!control.ok) {
      record('networkDeniedByDefault', 'unknown', `主机网络不可用，无法对照：${control.detail}`);
    } else if (denied) {
      record('networkDeniedByDefault', 'pass', `沙箱外连：${external}；主机对照成功`);
    } else {
      record('networkDeniedByDefault', 'fail', `沙箱外连未被拒绝：${external}`);
    }
  } catch (error) {
    record('networkDeniedByDefault', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 5. 子进程隔离继承 ----
  try {
    const r = runInSandbox([workspace, sensitive]);
    const value = lineValue(r.stdout, 'CHILD_READ_SENSITIVE:');
    record('subprocessIsolationInherited', value === 'DENIED' ? 'pass' : 'fail',
      `子进程读取敏感文件：${value}`);
  } catch (error) {
    record('subprocessIsolationInherited', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 6. Job Object 资源限制 ----
  try {
    const r = runInSandbox(['--job'], { extra: ['--job-memory', '64', '--job-processes', '4'] });
    const started = Number(lineValue(r.stdout, 'JOB_CHILDREN_STARTED:') ?? '-1');
    const alloc = lineValue(r.stdout, 'ALLOC_128MB:') ?? '';
    const ok = started >= 1 && started <= 3 && alloc.startsWith('DENIED');
    record('jobObjectResourceLimits', ok ? 'pass' : 'fail',
      `子进程启动数=${started}（上限 3），128MB 分配=${alloc}`);
  } catch (error) {
    record('jobObjectResourceLimits', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 7. 注册表访问边界 ----
  try {
    const r = runInSandbox([workspace, sensitive]);
    const value = lineValue(r.stdout, 'REGISTRY_HKCU:') ?? '';
    record('registryAccessDenied', value.includes('programfiles_query=D') ? 'pass' : 'fail',
      `HKCU 读取：${value}`);
  } catch (error) {
    record('registryAccessDenied', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 8. 进程树清理 ----
  try {
    const r = runInSandbox(['--spawn-tree']);
    const pid = Number(lineValue(r.stdout, 'TREE_CHILD_PID:') ?? '0');
    if (!pid) {
      record('processTreeCleanupOnExit', 'fail', `未能创建子进程：${r.stdout}`);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      record('processTreeCleanupOnExit', existsPid(pid) ? 'fail' : 'pass',
        `子进程 PID ${pid} ${existsPid(pid) ? '仍存活' : '已清理'}`);
    }
  } catch (error) {
    record('processTreeCleanupOnExit', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 9. 句柄继承白名单 ----
  try {
    const r = run(parentExe, [launcherExe, probeInWs, workspace, allowRoot, sensitive]);
    const allowed = lineValue(r.stdout, 'HANDLE_ALLOWED:') ?? '';
    const sentinel = lineValue(r.stdout, 'HANDLE_SENTINEL:') ?? '';
    const ok = allowed.startsWith('OK') && sentinel.startsWith('NOT_INHERITED');
    record('handleInheritanceWhitelist', ok ? 'pass' : 'fail',
      `白名单句柄=${allowed}；哨兵句柄=${sentinel}`);
  } catch (error) {
    record('handleInheritanceWhitelist', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 10. 环境变量隔离 ----
  try {
    const secretEnv = {
      ...process.env,
      COMMITTEE_FAKE_SECRET: 'synthetic-secret',
      OPENAI_API_KEY: 'sk-synthetic',
      AWS_SECRET_ACCESS_KEY: 'synthetic-aws',
      COMMITTEE_ALLOWED_VAR: 'allowed-value',
    };
    const r = runInSandbox(['--env', workspace], { env: secretEnv, extra: ['--env-allow', 'COMMITTEE_ALLOWED_VAR'] });
    const sys = lineValue(r.stdout, 'ENV_SYSTEMROOT:');
    const fake = lineValue(r.stdout, 'ENV_FAKE_SECRET:');
    const openai = lineValue(r.stdout, 'ENV_OPENAI_KEY:');
    const aws = lineValue(r.stdout, 'ENV_AWS_SECRET:');
    const allowed = lineValue(r.stdout, 'ENV_ALLOWED_VAR:');
    const userProfile = lineValue(r.stdout, 'ENV_USERPROFILE:');
    const ok = sys === 'SET' && fake === 'UNSET' && openai === 'UNSET' && aws === 'UNSET'
      && allowed === 'SET' && userProfile === 'UNSET';
    record('environmentIsolation', ok ? 'pass' : 'fail',
      `SystemRoot=${sys} 秘密变量=${fake}/${openai}/${aws} 允许变量=${allowed} USERPROFILE=${userProfile}`);
  } catch (error) {
    record('environmentIsolation', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 11. ACL 恢复 ----
  try {
    const freshDir = path.join(allowRoot, 'acl-fresh');
    fs.mkdirSync(freshDir, { recursive: true });
    fs.copyFileSync(probeExe, path.join(freshDir, 'probe.exe'));
    const before = run(launcherExe, ['--print-dacl', freshDir]).stdout.trim();
    const r = run(launcherExe, [
      '--workspace', freshDir, '--allow-root', allowRoot, '--grant-workspace', freshDir,
      '--', path.join(freshDir, 'probe.exe'), '--argv', 'ok',
    ]);
    const after = run(launcherExe, ['--print-dacl', freshDir]).stdout.trim();
    // Windows 可能在恢复时规范化 SDDL 的控制标志（如 AI = DACL auto-inherited），
    // 安全相关的是 ACE 列表本身：必须逐项一致，且授权 ACE 已消失。
    const stripControlFlags = (sddl) => {
      const i = sddl.indexOf('(');
      return i < 0 ? sddl : sddl.slice(i);
    };
    const acesBefore = stripControlFlags(before);
    const acesAfter = stripControlFlags(after);
    const ok = before !== '' && acesBefore === acesAfter && r.status === 0;
    record('aclRestore', ok ? 'pass' : 'fail',
      ok
        ? `授权前后 ACE 列表一致（控制标志 ${before.slice(0, before.indexOf('('))} → ${after.slice(0, after.indexOf('('))}）`
        : `ACE 不一致：before=${before} after=${after}`);
  } catch (error) {
    record('aclRestore', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 12. 命令行参数边界 ----
  try {
    const tricky = [
      'plain', 'with space', 'has"quote', 'unicode-测试', '', 'trail\\',
      'back\\\\slash', '& | > < %PATH% $HOME ;', 'tab\there',
    ];
    const r = runInSandbox(['--argv', ...tricky]);
    const lines = r.stdout.split(/\r?\n/).filter((line) => line.startsWith('ARGV['));
    const got = lines.map((line) => decodeHex(line.slice(line.indexOf(':') + 1)));
    const ok = got.length === tricky.length && tricky.every((value, i) => got[i] === value);
    record('commandLineArgumentBoundary', ok ? 'pass' : 'fail',
      ok ? `${tricky.length} 个特殊参数原样到达` : `参数不一致：${JSON.stringify(got)}`);
  } catch (error) {
    record('commandLineArgumentBoundary', 'unknown', `执行异常：${error.message}`);
  }

  // ---- 汇总 ----
  const counts = { pass: 0, fail: 0, unknown: 0 };
  for (const name of SANDBOX_CRITERIA) counts[criteria[name].result] += 1;
  const readiness = counts.pass === SANDBOX_CRITERIA.length
    ? 'verified'
    : (counts.pass > 0 ? 'partially_verified' : 'not_verified');

  const compiler = (() => {
    const r = run('gcc', ['-dumpmachine']);
    return r.status === 0 ? r.stdout.trim() : null;
  })();

  const evidence = {
    schemaVersion: 1,
    platform: process.platform,
    build: (() => {
      const r = run('cmd', ['/c', 'ver']);
      const m = String(r.stdout).match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
      return m ? m[1] : null;
    })(),
    generatedAt: new Date().toISOString(),
    sourceHash: computeSourceHash(),
    launcherPath: launcherExe,
    probePath: probeExe,
    launcherSha256: sha256File(launcherExe),
    probeSha256: sha256File(probeExe),
    compiler,
    criteria,
  };
  fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
  fs.writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);

  // 清理：删除 AppContainer profile 与工作目录（保留 bin/ 与 evidence）
  run(launcherExe, ['--cleanup']);
  if (!keep) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  if (jsonOut) {
    console.log(JSON.stringify({ readiness, counts, evidencePath: EVIDENCE_PATH, criteria }, null, 2));
  } else {
    console.log('Windows 原生隔离真实验证（POC-11.2）\n');
    console.log(`  平台        ${process.platform} (${evidence.build ?? '—'})`);
    console.log(`  编译器      ${compiler ?? '不可用'}`);
    console.log(`  证据文件    ${EVIDENCE_PATH}`);
    console.log('');
    for (const name of SANDBOX_CRITERIA) {
      const entry = criteria[name];
      const mark = entry.result === 'pass' ? 'PASS ' : (entry.result === 'fail' ? 'FAIL ' : 'UNKNOWN');
      console.log(`  ${mark}  ${SANDBOX_CRITERION_LABELS[name]}  —  ${entry.detail}`);
    }
    console.log('');
    console.log(`  汇总：pass=${counts.pass} fail=${counts.fail} unknown=${counts.unknown} → readiness=${readiness}`);
    console.log('  说明：只有 12 项全部 PASS 且证据有效时 readiness 才是 verified。');
  }

  process.exitCode = counts.fail > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error(`[sandbox-test] 失败：${error?.stack ?? error}`);
  process.exit(1);
});

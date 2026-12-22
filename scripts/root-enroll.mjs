#!/usr/bin/env node
// Root Enrollment CLI（POC-08）。
//
// **本脚本不会自动注册 Root。** 它只：
//   1. 显示当前状态
//   2. 生成一次性 Bootstrap Challenge 与注册选项
//   3. 提示你如何在浏览器完成 Passkey 注册
//   4. 等你显式执行 complete 子命令
//
// 用法：
//   node scripts/root-enroll.mjs status
//   node scripts/root-enroll.mjs begin --origin http://localhost:7801
//   node scripts/root-enroll.mjs complete --response <json> --challenge <challenge> --origin <origin>
//
// 安全边界：Enrollment 一旦完成，入口永久关闭。这是不可逆操作，
// 因此必须由你亲自执行。

import fs from 'node:fs';
import path from 'node:path';
import { openAuthStore } from '../src/auth/auth-store.mjs';
import { createWebAuthnService, AUTH_POLICY_DEFAULTS } from '../src/auth/webauthn-service.mjs';

const args = process.argv.slice(2);
const command = args[0] ?? 'status';

function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}

const home = flag('home', path.join(process.cwd(), 'data'));
const origin = flag('origin', AUTH_POLICY_DEFAULTS.origins[0]);

function openService() {
  fs.mkdirSync(path.join(home, 'auth'), { recursive: true });
  const store = openAuthStore({ file: path.join(home, 'auth', 'auth.db') });
  const svc = createWebAuthnService({
    store,
    policy: { origins: [origin] },
  });
  return { store, svc };
}

function printStatus(status) {
  console.log('Committee Root 状态\n');
  console.log(`  Root Principal      ${status.enrolled ? 'ENROLLED' : 'NOT ENROLLED'}`);
  console.log(`  Passkey 凭据数       ${status.credentialCount}`);
  console.log(`  初始注册入口         ${status.enrollmentClosed ? '已永久关闭' : '开放（仅一次）'}`);
  console.log(`  注册时间             ${status.enrolledAt ?? '—'}`);
  console.log(`  认证策略版本         ${status.policyVersion}`);
  console.log('');
  if (!status.enrolled) {
    console.log('  下一步：');
    console.log('    node scripts/root-enroll.mjs begin');
    console.log('  然后在浏览器打开本地控制台完成 Passkey 注册。');
    console.log('  **本工具不会自动注册 Root。**');
  }
}

async function main() {
  if (command === 'status') {
    const { store, svc } = openService();
    printStatus(svc.getRootStatus());
    store.close();
    return;
  }

  if (command === 'begin') {
    const { store, svc } = openService();
    try {
      const result = await svc.beginRootEnrollment({ origin, userAgent: 'cli' });
      const outFile = path.join(home, 'root-enroll-options.json');
      fs.writeFileSync(outFile, JSON.stringify({
        options: result.options,
        challenge: result.options.challenge,
        origin,
        rpId: result.rpId,
        createdAt: new Date().toISOString(),
      }, null, 2));
      console.log('Root Enrollment 已开始。\n');
      console.log(`  RP ID      ${result.rpId}`);
      console.log(`  Origin     ${origin}`);
      console.log(`  Challenge  ${result.options.challenge.slice(0, 32)}…`);
      console.log(`  选项已写入  ${outFile}`);
      console.log('');
      console.log('  下一步（必须由你亲自完成）：');
      console.log('    1. 启动本地控制台：npm run ui:locked');
      console.log('    2. 在浏览器打开 System → Security → Root Enrollment');
      console.log('    3. 用你的 Passkey 完成注册');
      console.log('');
      console.log('  **注册成功后入口永久关闭，无法重复。**');
      console.log('  也可以用 complete 子命令提交浏览器返回的注册响应。');
    } finally {
      store.close();
    }
    return;
  }

  if (command === 'complete') {
    const responseFile = flag('response');
    const challenge = flag('challenge');
    if (!responseFile || !challenge) {
      console.error('用法：complete --response <json文件> --challenge <challenge>');
      process.exitCode = 2;
      return;
    }
    const response = JSON.parse(fs.readFileSync(responseFile, 'utf8'));
    const { store, svc } = openService();
    try {
      const result = await svc.completeRootEnrollment({
        response, origin, expectedChallenge: challenge,
      });
      console.log('Root Enrollment 完成。\n');
      console.log(`  凭据数      ${svc.getRootStatus().credentialCount}`);
      console.log(`  入口状态    ${result.enrollmentClosed ? '已永久关闭' : '仍开放'}`);
      console.log(`  注册时间    ${svc.getRootStatus().enrolledAt}`);
      console.log('');
      console.log('  现在可以用 Passkey 登录本地控制台。');
    } finally {
      store.close();
    }
    return;
  }

  console.error(`未知命令：${command}`);
  console.error('可用：status / begin / complete');
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(`失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  process.exitCode = 1;
});

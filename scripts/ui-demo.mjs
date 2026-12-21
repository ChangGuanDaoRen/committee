#!/usr/bin/env node
// 启动 Demo 控制台（POC-06）。
//
// 创建临时工作区 → 初始化合成数据 → 启动本地 Server → 打印访问地址。
// 退出（Ctrl+C）时关闭数据库与 Server，并只清理本次创建的临时目录。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedDemo, DEMO_PERSONAS } from './poc-06-seed.mjs';
import { createApp } from '../src/server/app.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-ui-demo-'));
let c = null;
let srv = null;
let closing = false;

function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(target, { recursive: true, force: true }); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* 等句柄 */ } }
  }
  return false;
}

async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  console.log('\n正在关闭…');
  try { if (srv) await srv.stop(); } catch { /* 已关闭 */ }
  try { c?.close(); } catch { /* 已关闭 */ }
  // 只删除本次自己创建的临时目录
  const removed = cleanup(dir);
  console.log(`临时工作区已清理：${removed}`);
  process.exit(code);
}

try {
  console.log('正在初始化 Demo 数据（合成，非真实组织）…');
  const seeded = await seedDemo({ dir });
  c = seeded.committee;

  const app = createApp({ committee: c, mode: 'test_only', demoPersonas: DEMO_PERSONAS });
  srv = await app.start();

  console.log('');
  console.log('='.repeat(60));
  console.log('  Committee Local Control Panel · TEST ONLY');
  console.log('='.repeat(60));
  console.log(`  访问地址：${srv.url}`);
  console.log('');
  console.log('  Demo 身份（合成，非真实 Root / 委员）：');
  for (const alias of Object.keys(DEMO_PERSONAS)) {
    console.log(`    - ${alias}`);
  }
  console.log('');
  console.log('  所有数据均为合成演示数据；不连接真实模型、不接真实工具。');
  console.log('  按 Ctrl+C 退出并清理临时工作区。');
  console.log('='.repeat(60));
  console.log('');

  process.on('SIGINT', () => { void shutdown(0); });
  process.on('SIGTERM', () => { void shutdown(0); });
} catch (error) {
  console.error(`启动失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  await shutdown(1);
}

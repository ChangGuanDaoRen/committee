#!/usr/bin/env node
// 启动 Locked Shell 控制台（POC-06）。
//
// 不打开任何持久化数据库，不初始化组织数据，只展示静态 UI 与系统未配置说明。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee } from '../src/index.mjs';
import { createApp } from '../src/server/app.mjs';

// 用临时目录里的空库（不触碰任何真实数据）
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-ui-locked-'));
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
  const removed = cleanup(dir);
  console.log(`临时工作区已清理：${removed}`);
  process.exit(code);
}

try {
  c = openCommittee({ file: path.join(dir, 'org.db') }); // 默认 production_locked
  const app = createApp({ committee: c, mode: 'production_locked' });
  srv = await app.start();

  console.log('');
  console.log('='.repeat(60));
  console.log('  Committee Local Control Panel · PRODUCTION LOCKED');
  console.log('='.repeat(60));
  console.log(`  访问地址：${srv.url}`);
  console.log('');
  console.log('  当前没有真实认证提供方，因此：');
  console.log('    - 不提供任何 Demo 身份');
  console.log('    - 不开放任何组织写操作');
  console.log('    - 不加载候选治理规则');
  console.log('    - 不注册任何 Runtime Adapter');
  console.log('');
  console.log('  可以查看：系统版本、数据库能力、安全边界说明。');
  console.log('  按 Ctrl+C 退出。');
  console.log('='.repeat(60));
  console.log('');

  process.on('SIGINT', () => { void shutdown(0); });
  process.on('SIGTERM', () => { void shutdown(0); });
} catch (error) {
  console.error(`启动失败：${error?.code ?? error?.name}: ${error?.message ?? error}`);
  await shutdown(1);
}

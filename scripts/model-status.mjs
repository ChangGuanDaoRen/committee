#!/usr/bin/env node
// Model Provider 状态（POC-12）。只读：不调用真实模型。
import fs from 'node:fs';
import path from 'node:path';

const envFile = process.env.COMMITTEE_MODEL_STATUS_FILE || path.join(process.cwd(), 'temp', 'model-status.json');
if (process.env.COMMITTEE_MODEL_PROVIDERS) {
  console.log('Model Providers（由 COMMITTEE_MODEL_PROVIDERS 指定）');
  console.log(process.env.COMMITTEE_MODEL_PROVIDERS);
} else if (fs.existsSync(envFile)) {
  console.log(fs.readFileSync(envFile, 'utf8'));
} else {
  console.log('Model Providers：未配置');
  console.log('  POC-12 默认使用 Fake Provider（test_only）；真实 Provider 需宿主显式配置。');
  console.log('  不显示 API Key；不执行任何真实模型请求。');
}

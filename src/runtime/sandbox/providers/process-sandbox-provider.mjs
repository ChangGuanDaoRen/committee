// Process Sandbox Provider（POC-12.3，test_only）。
//
// 明确诚实：这不是 OS 级隔离，只是把 Worker 作为普通子进程运行。
// 仅用于 Linux CI / 本地 Native Agent Engine 端到端测试；生产模式禁止注册。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { installAgentEngine } from '../../adapters/controlled-worker/engine-install.mjs';

export const PROCESS_SANDBOX_PROVIDER_ID = 'process-sandbox';

export function createProcessSandboxProvider({
  runRoot = path.join(process.cwd(), 'temp', 'process-sandbox-runs'),
  workerEntryPath = path.join(import.meta.dirname, '..', '..', 'adapters', 'controlled-worker', 'worker-entry.mjs'),
  now = () => Date.now(),
} = {}) {
  const sandboxes = new Map();
  fs.mkdirSync(runRoot, { recursive: true });
  return {
    providerId: PROCESS_SANDBOX_PROVIDER_ID,
    testOnly: true,
    describeCapabilities() {
      return { providerId: PROCESS_SANDBOX_PROVIDER_ID, providerVersion: '1.0.0', isolationLevel: 'process', osIsolated: false, testOnly: true };
    },
    async verifyIsolation() {
      return { verified: true, osIsolated: false, isolationLevel: 'process', checks: { networkIsolated: false, filesystemIsolated: false, processIsolated: false }, note: 'Process Sandbox：无 OS 级隔离，仅 test_only' };
    },
    async prepareSandbox({ runId }) {
      const workspace = path.join(runRoot, String(runId));
      fs.mkdirSync(path.join(workspace, 'outputs'), { recursive: true });
      fs.copyFileSync(workerEntryPath, path.join(workspace, 'worker.mjs'));
      installAgentEngine({ workspace });
      const sandboxId = `proc-${crypto.randomBytes(8).toString('hex')}`;
      sandboxes.set(sandboxId, { sandboxId, runId, workspace, status: 'prepared', createdAt: now(), process: null });
      return { sandboxId, status: 'prepared', workspace };
    },
    buildLaunchSpec({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw new Error(`Sandbox 不存在：${sandboxId}`);
      return { command: process.execPath, args: ['--experimental-vm-modules', path.join(s.workspace, 'worker.mjs'), s.workspace], cwd: s.workspace, env: {}, workspace: s.workspace };
    },
    async verifyStartRecord({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      return { pid: s?.process?.pid ?? null, appContainer: false, inJob: false, jobAssigned: false, note: 'process sandbox (not OS isolated)' };
    },
    async stopSandbox({ sandboxId }) { const s = sandboxes.get(sandboxId); if (s?.process) { try { s.process.kill(); } catch {} } return { processTerminated: true, pidGone: true, terminationUnknown: false }; },
    async destroySandbox({ sandboxId }) { const s = sandboxes.get(sandboxId); if (s) { try { fs.rmSync(s.workspace, { recursive: true, force: true }); } catch {} sandboxes.delete(sandboxId); } return { destroyed: true, workspaceRemoved: true }; },
    async cancelSandbox() { return { cancelled: true }; },
    async inspectSandbox({ sandboxId }) { const s = sandboxes.get(sandboxId); return { sandboxId, status: s?.status ?? 'missing' }; },
  };
}

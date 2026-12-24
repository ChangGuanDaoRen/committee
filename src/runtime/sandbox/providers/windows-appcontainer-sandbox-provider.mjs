// Windows AppContainer Sandbox Provider（POC-12）。
//
// 把 POC-11.2 已验证的 Native Launcher 接入现有 Sandbox 合同。
//
// 关键安全规则：
//   - 每次 Run 独立 Workspace；只把该目录授予 AppContainer SID。
//   - 启动前必须验证证据链（12 项 PASS、源码 hash、二进制 hash、未过期）。
//   - Launcher 在 ResumeThread 之前写 start-record（TokenIsAppContainer + Job 归属）；
//     父进程必须读到该记录，读不到就拒绝。
//   - 没有普通子进程降级路径。
//   - Worker 默认无网络 capability。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sandboxError, SANDBOX_ERROR } from '../sandbox-errors.mjs';
import { validateSandboxRequest, DEFAULT_RESOURCE_LIMITS } from '../sandbox-policy.mjs';
import { loadSandboxEvidence, SANDBOX_CRITERIA, sha256File } from '../windows/sandbox-evidence.mjs';
import { recordRuntimeIntegration } from '../windows/runtime-integration-evidence.mjs';

export const WINDOWS_APPCONTAINER_PROVIDER_ID = 'windows-appcontainer';

function isUnder(child, root) {
  const rel = path.relative(path.resolve(root), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function waitForFile(file, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}

export function createWindowsAppContainerSandboxProvider({
  runRoot = path.join(os.tmpdir(), 'committee-sandbox-runs'),
  launcherPath = null,
  workerEntryPath = path.join(import.meta.dirname, '..', '..', 'adapters', 'controlled-worker', 'worker-entry.mjs'),
  nodeExecutable = process.execPath,
  evidencePath = undefined,
  maxAgeDays = 7,
  now = () => Date.now(),
  spawnImpl = spawn,
} = {}) {
  const sandboxes = new Map();
  fs.mkdirSync(runRoot, { recursive: true });

  function loadEvidence() {
    return loadSandboxEvidence({ platform: process.platform, evidencePath, maxAgeDays, now });
  }

  function verifiedLauncher() {
    if (process.platform !== 'win32') {
      throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE, 'Windows AppContainer Provider 只在 win32 可用');
    }
    const evidence = loadEvidence();
    if (evidence.status !== 'valid') {
      throw sandboxError(SANDBOX_ERROR.PRODUCTION_REQUIRES_ISOLATION,
        `Sandbox 证据无效（${evidence.status}）：${evidence.meta?.reason ?? ''}`);
    }
    const failing = SANDBOX_CRITERIA.filter((name) => evidence.criteria[name]?.result !== 'pass');
    if (failing.length > 0) {
      throw sandboxError(SANDBOX_ERROR.PRODUCTION_REQUIRES_ISOLATION,
        `Sandbox 证据存在未通过判据：${failing.join(', ')}`);
    }
    const candidate = launcherPath ?? evidence.meta?.launcherPath;
    if (!candidate || !fs.existsSync(candidate)) {
      throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE, 'Launcher 文件缺失');
    }
    const actualHash = sha256File(candidate);
    if (actualHash !== evidence.meta?.launcherSha256) {
      throw sandboxError(SANDBOX_ERROR.PRODUCTION_REQUIRES_ISOLATION,
        'Launcher hash 与证据不一致（可能被替换）');
    }
    return { launcherPath: candidate, launcherSha256: actualHash, evidence };
  }

  return {
    providerId: WINDOWS_APPCONTAINER_PROVIDER_ID,
    testOnly: false,

    describeCapabilities() {
      return {
        providerId: WINDOWS_APPCONTAINER_PROVIDER_ID,
        providerVersion: '1.0.0',
        isolationLevel: 'os-container',
        osIsolated: true,
        testOnly: false,
        platform: 'win32',
        supportsNetworkNone: true,
        supportsReadOnlyRoot: true,
        supportsCapDrop: true,
        supportsResourceLimits: true,
        supportsMounts: false,
        requiresVerifiedEvidence: true,
        workerPath: 'AppContainer',
      };
    },

    async inspectHost() {
      if (process.platform !== 'win32') {
        return { available: false, engine: 'windows-appcontainer', reason: '非 Windows 平台' };
      }
      const evidence = loadEvidence();
      return {
        available: evidence.status === 'valid',
        engine: 'windows-appcontainer',
        engineVersion: 'poc-12',
        evidenceStatus: evidence.status,
        evidenceReason: evidence.meta?.reason ?? null,
        launcherPresent: Boolean(launcherPath ?? evidence.meta?.launcherPath) &&
          fs.existsSync(launcherPath ?? evidence.meta?.launcherPath ?? ''),
      };
    },

    async validateImage({ image } = {}) {
      const verified = verifiedLauncher();
      if (image && path.resolve(String(image)) !== path.resolve(verified.launcherPath)) {
        throw sandboxError(SANDBOX_ERROR.IMAGE_MISSING, `只允许已验证的 Launcher：${verified.launcherPath}`);
      }
      return { ok: true, image: verified.launcherPath, digest: verified.launcherSha256 };
    },

    async prepareSandbox(request = {}) {
      const runId = String(request.runId ?? '');
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(runId)) {
        throw sandboxError(SANDBOX_ERROR.POLICY_VIOLATION, `runId 不合法：${runId}`);
      }
      validateSandboxRequest({
        networkMode: 'none',
        privileged: false,
        capAdd: [],
        mounts: [],
        writableRunRoot: path.join(runRoot, runId),
        resourceLimits: { ...DEFAULT_RESOURCE_LIMITS, ...(request.resourceLimits ?? {}) },
      });
      const workspace = path.join(runRoot, runId);
      if (!isUnder(workspace, runRoot)) {
        throw sandboxError(SANDBOX_ERROR.POLICY_VIOLATION, 'Run workspace 越界');
      }
      fs.mkdirSync(path.join(workspace, 'outputs'), { recursive: true });
      fs.mkdirSync(path.join(workspace, 'tmp'), { recursive: true });
      // Node 可执行文件硬链接到 workspace（同一卷），避免把整个安装目录暴露给容器
      const nodeTarget = path.join(workspace, 'node.exe');
      if (!fs.existsSync(nodeTarget)) {
        try { fs.linkSync(nodeExecutable, nodeTarget); }
        catch { fs.copyFileSync(nodeExecutable, nodeTarget); }
      }
      const workerTarget = path.join(workspace, 'worker.mjs');
      fs.copyFileSync(workerEntryPath, workerTarget);
      const sandboxId = `winapp-${crypto.randomBytes(8).toString('hex')}`;
      sandboxes.set(sandboxId, {
        sandboxId, runId, workspace, status: 'prepared', createdAt: now(),
        process: null, launcherProof: null,
      });
      return { sandboxId, status: 'prepared', workspace };
    },

    /** 构造启动命令（供 Bridge Client 直接 spawn，保留 stdio 管道所有权）。 */
    buildLaunchSpec({ sandboxId } = {}) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      const verified = verifiedLauncher();
      const startRecord = path.join(s.workspace, 'start-record.json');
      const args = [
        '--workspace', s.workspace,
        '--allow-root', runRoot,
        '--grant-workspace', s.workspace,
        '--job-memory', '256',
        '--job-processes', '16',
        '--start-record', startRecord,
        '--',
        path.join(s.workspace, 'node.exe'),
        '--preserve-symlinks-main',
        path.join(s.workspace, 'worker.mjs'),
        s.workspace,
      ];
      const env = {};
      for (const key of ['SystemRoot', 'SystemDrive', 'windir', 'PATH', 'TEMP', 'TMP']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      return {
        command: verified.launcherPath,
        args,
        cwd: s.workspace,
        env,
        workspace: s.workspace,
        startRecordPath: startRecord,
        launcherPath: verified.launcherPath,
        launcherSha256: verified.launcherSha256,
      };
    },

    /** 读取并校验 Launcher 的 start-record（Token/Job 证明）。 */
    async verifyStartRecord({ sandboxId, timeoutMs = 15000 } = {}) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      const record = path.join(s.workspace, 'start-record.json');
      const ok = await waitForFile(record, timeoutMs);
      // 记住本次使用的 Launcher 身份，供 Runtime 证据记录使用
      const verified = verifiedLauncher();
      s.launcherPath = verified.launcherPath;
      s.launcherSha256 = verified.launcherSha256;
      if (!ok) {
        s.status = 'failed';
        throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE,
          'Launcher 未产生 start-record（Token/Job 验证失败）');
      }
      let proof;
      try { proof = JSON.parse(fs.readFileSync(record, 'utf8')); } catch {
        s.status = 'failed';
        throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE, 'start-record 不可解析');
      }
      if (proof.appContainer !== true || proof.inJob !== true || proof.jobAssigned !== true) {
        s.status = 'failed';
        throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE,
          `start-record 验证失败：${JSON.stringify(proof).slice(0, 200)}`);
      }
      s.launcherProof = proof;
      s.status = 'running';
      recordRuntimeIntegration({
        runId: s.runId,
        adapterId: 'controlled-worker',
        providerId: WINDOWS_APPCONTAINER_PROVIDER_ID,
        launcherPath: s.launcherPath ?? null,
        launcherSha256: s.launcherSha256 ?? null,
        workerPid: proof.pid,
        jobObject: proof.inJob ? 'assigned' : null,
        networkMode: 'none',
        workspace: s.workspace,
        tokenVerified: true,
        jobVerified: true,
        now,
      });
      return proof;
    },

    async startSandbox({ sandboxId, timeoutMs = 120000 } = {}) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      if (s.status === 'running') throw sandboxError(SANDBOX_ERROR.SANDBOX_ALREADY_STARTED, 'Sandbox 已启动');

      const verified = verifiedLauncher();
      const startRecord = path.join(s.workspace, 'start-record.json');
      const args = [
        '--workspace', s.workspace,
        '--allow-root', runRoot,
        '--grant-workspace', s.workspace,
        '--job-memory', '256',
        '--job-processes', '16',
        '--start-record', startRecord,
        '--',
        path.join(s.workspace, 'node.exe'),
        path.join(s.workspace, 'worker.mjs'),
        s.workspace,
      ];
      const env = {};
      for (const key of ['SystemRoot', 'SystemDrive', 'windir', 'PATH', 'TEMP', 'TMP']) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      const child = spawnImpl(verified.launcherPath, args, {
        cwd: s.workspace,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      s.process = child;
      s.status = 'starting';
      s.startedAt = now();

      const ok = await waitForFile(startRecord, 15000);
      if (!ok) {
        try { child.kill(); } catch { /* ignore */ }
        s.status = 'failed';
        throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE,
          'Launcher 未产生 start-record（Token/Job 验证失败）');
      }
      let proof;
      try { proof = JSON.parse(fs.readFileSync(startRecord, 'utf8')); } catch {
        try { child.kill(); } catch { /* ignore */ }
        s.status = 'failed';
        throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE, 'start-record 不可解析');
      }
      if (proof.appContainer !== true || proof.inJob !== true || proof.jobAssigned !== true) {
        try { child.kill(); } catch { /* ignore */ }
        s.status = 'failed';
        throw sandboxError(SANDBOX_ERROR.PROVIDER_UNAVAILABLE,
          `start-record 验证失败：${JSON.stringify(proof).slice(0, 200)}`);
      }
      s.launcherProof = proof;
      s.status = 'running';
      recordRuntimeIntegration({
        runId: s.runId,
        adapterId: 'controlled-worker',
        providerId: WINDOWS_APPCONTAINER_PROVIDER_ID,
        launcherPath: verified.launcherPath,
        launcherSha256: verified.launcherSha256,
        workerPid: proof.pid,
        jobObject: proof.inJob ? 'assigned' : null,
        networkMode: 'none',
        workspace: s.workspace,
        tokenVerified: true,
        jobVerified: true,
        now,
      });
      return {
        sandboxId,
        status: 'running',
        pid: proof.pid,
        appContainerSid: proof.appContainerSid ?? null,
        inJob: proof.inJob === true,
        launcherProof: proof,
        process: child,
        workspace: s.workspace,
        timeoutMs,
      };
    },

    async cancelSandbox({ sandboxId } = {}) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      if (s.process && !s.process.killed) {
        try { s.process.kill(); } catch { /* ignore */ }
      }
      s.status = 'cancelled';
      return { cancelled: true, status: 'cancelled', pidGone: !s.process || s.process.killed };
    },

    async inspectSandbox({ sandboxId } = {}) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      return {
        sandboxId,
        runId: s.runId,
        status: s.status,
        pid: s.process?.pid ?? null,
        killed: s.process?.killed ?? null,
        exitCode: s.process?.exitCode ?? null,
        launcherProof: s.launcherProof,
        workspacePresent: fs.existsSync(s.workspace),
      };
    },

    async destroySandbox({ sandboxId, retainDiagnostics = false } = {}) {
      const s = sandboxes.get(sandboxId);
      if (!s) return { destroyed: false, reason: 'not found' };
      if (s.process && !s.process.killed) {
        try { s.process.kill(); } catch { /* ignore */ }
      }
      let workspaceRemoved = false;
      if (!retainDiagnostics) {
        // 等待 Job 终止进程树后再删；Windows 文件句柄释放有延迟
        for (let i = 0; i < 20; i += 1) {
          try { fs.rmSync(s.workspace, { recursive: true, force: true }); workspaceRemoved = true; break; }
          catch { const until = Date.now() + 100; while (Date.now() < until) { /* wait */ } }
        }
      }
      s.status = 'destroyed';
      sandboxes.delete(sandboxId);
      return { destroyed: true, workspaceRemoved, retained: retainDiagnostics };
    },

    async verifyIsolation() {
      if (process.platform !== 'win32') {
        return { osIsolated: false, isolationLevel: 'os-container', verified: false, applicable: false,
          checks: {}, note: '非 Windows 平台：not_applicable' };
      }
      const evidence = loadEvidence();
      const checks = {};
      for (const name of SANDBOX_CRITERIA) {
        checks[name] = evidence.criteria[name]?.result ?? 'unknown';
      }
      const allPass = Object.values(checks).every((v) => v === 'pass');
      return {
        osIsolated: allPass && evidence.status === 'valid',
        isolationLevel: 'os-container',
        verified: allPass && evidence.status === 'valid',
        applicable: true,
        evidenceStatus: evidence.status,
        evidenceReason: evidence.meta?.reason ?? null,
        checks,
        note: allPass ? '12 项真实测试证据全部 PASS' : '存在未通过/未验证判据',
      };
    },

    close() {
      for (const s of sandboxes.values()) {
        if (s.process && !s.process.killed) { try { s.process.kill(); } catch { /* ignore */ } }
      }
      sandboxes.clear();
    },

    __sandboxesForTests() { return sandboxes; },
  };
}

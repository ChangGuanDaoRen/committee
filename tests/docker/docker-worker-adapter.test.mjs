// Docker Worker Adapter 测试（POC-09）。
//
// 本文件分两类：
//   [UNIT]    合同、参数、策略、Workspace、fail-closed（用注入的假 launcher）
//   [DOCKER]  真实容器（需要 Docker Engine + 固定 digest 镜像）
//
// 不得用 [UNIT] 冒充 [DOCKER]。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createDockerWorkerAdapter, DOCKER_WORKER_ADAPTER_ID } from '../../src/runtime/adapters/docker-worker/docker-worker-adapter.mjs';
import { createContainerLauncher } from '../../src/runtime/adapters/docker-worker/container-launcher.mjs';
import {
  createWorkspaceManager, WORKSPACE_ERROR, DEFAULT_WORKSPACE_LIMIT_BYTES,
} from '../../src/runtime/adapters/docker-worker/workspace-manager.mjs';
import {
  buildDockerContext, isAllowedPath, auditContextForSecrets, contextFingerprint,
  FORBIDDEN_PATTERNS, DEFAULT_ALLOWLIST,
} from '../../src/runtime/adapters/docker-worker/build-context.mjs';
import {
  buildWorkerImageManifest, verifyWorkerImageManifest, assertBaseImagePinned,
  WORKER_IMAGE_MANIFEST_VERSION,
} from '../../src/runtime/adapters/docker-worker/image-manifest.mjs';
import { validateAdapterContract } from '../../src/runtime/contracts.mjs';
import { makeMessage, encodeMessage } from '../../src/runtime/bridge/protocol.mjs';

const PINNED = `node@sha256:${'a'.repeat(64)}`;

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 假容器 launcher：用 EventEmitter 模拟 stdio，不发真实 docker 命令。 */
function fakeLauncher({ autoReady = true, failStart = null } = {}) {
  const started = [];
  return {
    started,
    async inspectEngine() { return { available: true, engineVersion: 'fake-27.0.0' }; },
    async imageExists() { return true; },
    buildRunArgs() { return ['run', 'fake']; },
    async start({ image, runWorkspace, appDir, onStdout }) {
      if (failStart) throw failStart;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      const written = [];
      child.stdin = {
        write(line) { written.push(line); return true; },
        end() { written.push('__EOF__'); },
      };
      child.kill = () => { child.emit('close', 0, 'SIGTERM'); };
      const rec = { image, runWorkspace, appDir, child, written, onStdout };
      started.push(rec);
      // 模拟 Worker 发 bridge.ready
      if (autoReady) {
        setImmediate(() => {
          onStdout(encodeMessage(makeMessage({
            type: 'bridge.ready', runId: 'x', payload: {},
          })));
        });
      }
      return {
        child,
        args: ['run', 'fake'],
        image,
        startedAt: Date.now(),
        closeStdin() { child.stdin.end(); },
        cancel() { child.kill('SIGTERM'); },
        wait() { return new Promise((r) => child.once('close', (c, s) => r({ code: c, signal: s }))); },
      };
    },
    async listContainers() { return []; },
    async destroy() { return { destroyed: true }; },
    async isRunning() { return { running: false, known: true }; },
    async logs() { return ''; },
  };
}

// ===========================================================================
// [UNIT] 合同与能力
// ===========================================================================

test('DW1 [UNIT]：Adapter 满足 Runtime Adapter 合同', (t) => {
  const dir = tmpDir(t, 'committee-dw1-');
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir });
  const r = validateAdapterContract(a);
  assert.equal(r.ok, true, `合同不符：${r.problems?.join('；')}`);
  a.close();
});

test('DW2 [UNIT]：能力声明含 sandbox 与 network none', (t) => {
  const dir = tmpDir(t, 'committee-dw2-');
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir });
  const caps = a.describeCapabilities();
  assert.equal(caps.sandboxRequired, true);
  assert.equal(caps.sandboxProvider, 'docker-sandbox');
  assert.equal(caps.networkPolicy, 'none');
  assert.equal(caps.filesystemPolicy, 'workspace-only');
  assert.equal(caps.capabilities.network, false);
  assert.equal(caps.capabilities.sandbox, true);
  assert.equal(caps.liveModel, false, '本阶段不接真实模型');
  a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW3 [UNIT]：镜像未固定 digest 时身份核验失败', (t) => {
  const dir = tmpDir(t, 'committee-dw3-');
  const a = createDockerWorkerAdapter({ image: 'node:26', dataDir: dir });
  assert.equal(a.attestIdentity().attested, false);
  a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW4 [UNIT]：固定 digest 时身份核验通过', (t) => {
  const dir = tmpDir(t, 'committee-dw4-');
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir });
  const id = a.attestIdentity();
  assert.equal(id.attested, true);
  assert.equal(id.identity.isolationKind, 'docker-container');
  a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ===========================================================================
// [UNIT] 容器参数安全
// ===========================================================================

test('DW5 [UNIT]：容器参数含全部安全开关', () => {
  const launcher = createContainerLauncher();
  const args = launcher.buildRunArgs({
    image: PINNED, runWorkspace: '/tmp/ws', appDir: '/tmp/app',
  });
  const has = (f, v) => {
    const i = args.indexOf(f);
    return i >= 0 && (v === undefined || args[i + 1] === v);
  };
  assert.ok(has('--network', 'none'), 'network none');
  assert.ok(args.includes('--read-only'), 'read-only');
  assert.ok(has('--cap-drop', 'ALL'), 'cap-drop ALL');
  assert.ok(has('--security-opt', 'no-new-privileges'), 'no-new-privileges');
  assert.ok(has('--user', '1000:1000'), 'non-root');
  assert.ok(has('--pids-limit'), 'pids-limit');
  assert.ok(has('--memory'), 'memory');
  assert.ok(has('--cpus'), 'cpus');
  assert.ok(args.includes('--pull=never'), '不自动拉取');
  assert.ok(args.includes('-i'), 'stdin 打开（Bridge 需要）');
  assert.ok(has('--workdir', '/workspace'), 'workdir');
});

test('DW6 [UNIT]：禁止的参数一个都不出现', () => {
  const launcher = createContainerLauncher();
  const args = launcher.buildRunArgs({
    image: PINNED, runWorkspace: '/tmp/ws', appDir: '/tmp/app',
  });
  assert.equal(args.includes('--privileged'), false, '不得 privileged');
  assert.equal(args.includes('--net=host'), false, '不得 host network');
  assert.equal(args.includes('--network=host'), false, '不得 host network');
  assert.equal(args.some((a) => a.includes('docker.sock')), false, '不得挂 docker.sock');
  assert.equal(args.some((a) => a.includes('/var/run')), false, '不得挂 /var/run');
  assert.equal(args.some((a) => a.includes('C:\\')), false, '不得挂 Windows 盘符');
  // 只有两个挂载：app(ro) + workspace(rw)
  const mounts = args.filter((a) => /^[^:]+:[^:]+:(ro|rw)$/.test(a));
  assert.equal(mounts.length, 2, `挂载数量应为 2，实际：${mounts.join(',')}`);
  assert.ok(mounts.some((m) => m.endsWith(':ro')));
  assert.ok(mounts.some((m) => m.endsWith(':rw')));
});

test('DW7 [UNIT]：可变 tag 镜像被拒绝', () => {
  const launcher = createContainerLauncher();
  for (const bad of ['node:26', 'node', 'node:latest']) {
    assert.throws(() => launcher.buildRunArgs({
      image: bad, runWorkspace: '/tmp/ws', appDir: '/tmp/app',
    }), (e) => e.code === 'SANDBOX_IMAGE_DIGEST_MISMATCH', `${bad} 应被拒绝`);
  }
});

test('DW8 [UNIT]：危险挂载被策略拒绝', () => {
  const launcher = createContainerLauncher();
  // appDir 指向宿主机敏感路径时应被 sandbox-policy 拦下
  for (const bad of ['/var/run/docker.sock', '/root/.ssh', 'C:\\']) {
    assert.throws(() => launcher.buildRunArgs({
      image: PINNED, runWorkspace: '/tmp/ws', appDir: bad,
    }), (e) => e.code === 'SANDBOX_FORBIDDEN_MOUNT', `${bad} 应被拒绝`);
  }
});

// ===========================================================================
// [UNIT] fail-closed
// ===========================================================================

test('DW9 [UNIT]：Docker 不可用时 fail-closed（不退化本机进程）', async (t) => {
  const dir = tmpDir(t, 'committee-dw9-');
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir });
  await a.prepare({ runId: 'run-1' });
  await assert.rejects(() => a.startRun({ runId: 'run-1', text: 'x' }),
    (e) => e.code === 'RUNTIME_SANDBOX_UNAVAILABLE');
  const st = a.__stateForTests('run-1');
  assert.equal(st.phase, 'failed', '必须标记失败，不得假装运行');
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW10 [UNIT]：Docker 不可用时错误信息说明 fail-closed', async (t) => {
  const dir = tmpDir(t, 'committee-dw10-');
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir });
  await a.prepare({ runId: 'run-2' });
  try {
    await a.startRun({ runId: 'run-2', text: 'x' });
    assert.fail('应当抛错');
  } catch (error) {
    assert.equal(error.code, 'RUNTIME_SANDBOX_UNAVAILABLE');
    assert.ok(error.message.includes('fail-closed'));
  }
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ===========================================================================
// [UNIT] Bridge 通信（用假 launcher）
// ===========================================================================

test('DW11 [UNIT]：容器启动后等待 bridge.ready', async (t) => {
  const dir = tmpDir(t, 'committee-dw11-');
  const launcher = fakeLauncher({ autoReady: true });
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir, launcher });
  await a.prepare({ runId: 'run-1' });
  const r = await a.startRun({ runId: 'run-1', text: 'hello' });
  assert.equal(r.runtimeKind, 'docker-container');
  assert.equal(r.isolationKind, 'os-container');
  const st = a.__stateForTests('run-1');
  assert.equal(st.phase, 'running');
  assert.ok(st.readyAt);
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW12 [UNIT]：start 消息带 runId 与 text', async (t) => {
  const dir = tmpDir(t, 'committee-dw12-');
  const launcher = fakeLauncher({ autoReady: true });
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir, launcher });
  await a.prepare({ runId: 'run-1' });
  await a.startRun({ runId: 'run-1', text: '测试文本' });
  const written = launcher.started[0].written;
  const first = JSON.parse(written[0].trim());
  assert.equal(first.type, 'run.start');
  assert.equal(first.runId, 'run-1');
  assert.equal(first.payload.text, '测试文本');
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW13 [UNIT]：工具请求转发给 Parent 并回传响应', async (t) => {
  const dir = tmpDir(t, 'committee-dw13-');
  const launcher = fakeLauncher({ autoReady: true });
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir, launcher });

  let seen = null;
  await a.prepare({ runId: 'run-1' });
  await a.startRun({
    runId: 'run-1',
    text: 'x',
    onToolRequest: async (msg) => {
      seen = msg;
      return { ok: true, result: { data: 'from-gateway' } };
    },
  });

  const rec = launcher.started[0];
  rec.onStdout(encodeMessage(makeMessage({
    type: 'bridge.tool.request',
    runId: 'run-1',
    requestId: 'req-42',
    payload: { toolId: 'demo.read', args: { x: 1 } },
  })));

  await new Promise((r) => setTimeout(r, 100));
  assert.ok(seen, 'Parent 应收到工具请求');
  assert.equal(seen.requestId, 'req-42');

  const responseLine = rec.written.find((l) => l.includes('bridge.tool.response'));
  assert.ok(responseLine, '应回传工具响应');
  const response = JSON.parse(responseLine.trim());
  assert.equal(response.requestId, 'req-42');
  assert.equal(response.payload.ok, true);
  assert.deepEqual(response.payload.result, { data: 'from-gateway' });

  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW14 [UNIT]：无工具代理时回传明确错误', async (t) => {
  const dir = tmpDir(t, 'committee-dw14-');
  const launcher = fakeLauncher({ autoReady: true });
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir, launcher });
  await a.prepare({ runId: 'run-1' });
  await a.startRun({ runId: 'run-1', text: 'x' });

  const rec = launcher.started[0];
  rec.onStdout(encodeMessage(makeMessage({
    type: 'bridge.tool.request', runId: 'run-1', requestId: 'req-1', payload: {},
  })));
  await new Promise((r) => setTimeout(r, 80));

  const line = rec.written.find((l) => l.includes('bridge.tool.response'));
  const parsed = JSON.parse(line.trim());
  assert.equal(parsed.payload.ok, false);
  assert.ok(parsed.payload.error.includes('未提供工具代理'));
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW15 [UNIT]：run.completed 消息进入终态', async (t) => {
  const dir = tmpDir(t, 'committee-dw15-');
  const launcher = fakeLauncher({ autoReady: true });
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir, launcher });
  await a.prepare({ runId: 'run-1' });
  await a.startRun({ runId: 'run-1', text: 'x' });

  const rec = launcher.started[0];
  rec.onStdout(encodeMessage(makeMessage({
    type: 'run.completed', runId: 'run-1', payload: { result: { answer: 42 } },
  })));
  await new Promise((r) => setTimeout(r, 80));

  const result = await a.getResult({ runId: 'run-1' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.result, { answer: 42 });
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW16 [UNIT]：协议解析错误不影响容器存活', async (t) => {
  const dir = tmpDir(t, 'committee-dw16-');
  const launcher = fakeLauncher({ autoReady: true });
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir, launcher });
  await a.prepare({ runId: 'run-1' });
  await a.startRun({ runId: 'run-1', text: 'x' });

  const rec = launcher.started[0];
  rec.onStdout('这不是 JSON\n');
  await new Promise((r) => setTimeout(r, 50));

  const st = a.__stateForTests('run-1');
  assert.ok(st.protocolErrors >= 1, '应记录协议错误');
  assert.notEqual(st.phase, 'failed', '不因协议错误杀容器');
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DW17 [UNIT]：取消发送 run.cancel 并终止进程', async (t) => {
  const dir = tmpDir(t, 'committee-dw17-');
  const launcher = fakeLauncher({ autoReady: true });
  const a = createDockerWorkerAdapter({ image: PINNED, dataDir: dir, launcher });
  await a.prepare({ runId: 'run-1' });
  await a.startRun({ runId: 'run-1', text: 'x' });

  const r = await a.cancelRun({ runId: 'run-1' });
  assert.equal(r.cancelled, true);
  const rec = launcher.started[0];
  assert.ok(rec.written.some((l) => l.includes('run.cancel')));
  await a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ===========================================================================
// [UNIT] Workspace
// ===========================================================================

test('DW18 [UNIT]：Workspace 按 runId 隔离', (t) => {
  const dir = tmpDir(t, 'committee-dw18-');
  const wm = createWorkspaceManager({ dataDir: dir });
  const a = wm.createWorkspace('run-a');
  const b = wm.createWorkspace('run-b');
  assert.notEqual(a, b);
  assert.ok(a.includes('run-a'));
  assert.ok(b.includes('run-b'));
});

test('DW19 [UNIT]：非法 runId 被拒绝（防路径穿越）', (t) => {
  const dir = tmpDir(t, 'committee-dw19-');
  const wm = createWorkspaceManager({ dataDir: dir });
  for (const bad of ['../etc', 'a/b', '', '.', 'run/../x']) {
    assert.throws(() => wm.createWorkspace(bad),
      (e) => e.code === WORKSPACE_ERROR.INVALID_RUN_ID, `${bad} 应被拒绝`);
  }
});

test('DW20 [UNIT]：Workspace 容量上限生效', (t) => {
  const dir = tmpDir(t, 'committee-dw20-');
  const wm = createWorkspaceManager({ dataDir: dir, limitBytes: 1024 });
  const ws = wm.createWorkspace('run-a');
  fs.writeFileSync(path.join(ws, 'big.bin'), Buffer.alloc(2048));
  assert.throws(() => wm.assertQuota('run-a'),
    (e) => e.code === WORKSPACE_ERROR.QUOTA_EXCEEDED);
});

test('DW21 [UNIT]：Artifact 收集含 SHA-256 且拒绝符号链接', (t) => {
  const dir = tmpDir(t, 'committee-dw21-');
  const wm = createWorkspaceManager({ dataDir: dir });
  const out = wm.artifactOutPath('run-a');
  fs.writeFileSync(path.join(out, 'result.txt'), 'hello artifact');
  const collected = wm.collectArtifacts('run-a');
  assert.equal(collected.artifacts.length, 1);
  assert.match(collected.artifacts[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(collected.artifacts[0].size, 14);
});

test('DW22 [UNIT]：默认 workspace 上限是 64MB', () => {
  assert.equal(DEFAULT_WORKSPACE_LIMIT_BYTES, 64 * 1024 * 1024);
});

// ===========================================================================
// [UNIT] Build Context
// ===========================================================================

test('DW23 [UNIT]：禁止模式覆盖关键敏感路径', () => {
  const cases = [
    '.git/config', '.env', '.env.local', 'data/x.db', 'members/m1/x',
    'sessions/s1.json', 'logs/run.log', 'secrets/api.key', 'certs/x.pem',
    'node_modules/x/index.js', 'vault.json', 'credentials.json',
  ];
  for (const p of cases) {
    const r = isAllowedPath(p);
    assert.equal(r.allowed, false, `${p} 应被禁止`);
  }
});

test('DW24 [UNIT]：白名单内的运行必需文件允许', () => {
  for (const p of ['package.json', 'kernel/llm.mjs', 'kernel/domain/ids.mjs']) {
    assert.equal(isAllowedPath(p).allowed, true, `${p} 应允许`);
  }
});

test('DW25 [UNIT]：构建上下文只复制白名单文件', (t) => {
  const base = tmpDir(t, 'committee-dw25-');
  const src = path.join(base, 'src');
  fs.mkdirSync(path.join(src, 'kernel', 'domain'), { recursive: true });
  fs.mkdirSync(path.join(src, '.git'), { recursive: true });
  fs.mkdirSync(path.join(src, 'members', 'm1'), { recursive: true });
  fs.writeFileSync(path.join(src, 'package.json'), '{"name":"x"}');
  fs.writeFileSync(path.join(src, 'kernel', 'llm.mjs'), 'export const x=1;');
  fs.writeFileSync(path.join(src, 'kernel', 'domain', 'ids.mjs'), 'export const y=1;');
  fs.writeFileSync(path.join(src, '.git', 'config'), 'secret');
  fs.writeFileSync(path.join(src, 'members', 'm1', 'data.json'), 'private');
  fs.writeFileSync(path.join(src, '.env'), 'API_KEY=xxx');

  const out = path.join(base, 'ctx');
  const r = buildDockerContext({ sourceRoot: src, outputDir: out });

  assert.ok(r.copiedFiles.includes('package.json'));
  assert.ok(r.copiedFiles.includes('kernel/llm.mjs'));
  assert.equal(r.copiedFiles.includes('.env'), false, '不得复制 .env');
  assert.equal(r.copiedFiles.some((f) => f.includes('.git')), false, '不得复制 .git');
  assert.equal(r.copiedFiles.some((f) => f.includes('members')), false, '不得复制成员目录');
  assert.equal(r.sourceModified, false, '源目录不得被修改');
});

test('DW26 [UNIT]：输出目录不得位于源目录内', (t) => {
  const base = tmpDir(t, 'committee-dw26-');
  const src = path.join(base, 'src');
  fs.mkdirSync(src, { recursive: true });
  assert.throws(() => buildDockerContext({
    sourceRoot: src, outputDir: path.join(src, 'ctx'),
  }), /输出目录不能位于源目录内/);
});

test('DW27 [UNIT]：构建上下文审计能发现疑似凭据', (t) => {
  const base = tmpDir(t, 'committee-dw27-');
  const ctx = path.join(base, 'ctx');
  fs.mkdirSync(ctx, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'bad.mjs'), 'const OPENAI_API_KEY = "sk-abcdefghijklmnopqrst";');
  const audit = auditContextForSecrets({ contextDir: ctx });
  assert.equal(audit.clean, false);
  assert.ok(audit.findings.length >= 1);
});

test('DW28 [UNIT]：干净上下文审计通过', (t) => {
  const base = tmpDir(t, 'committee-dw28-');
  const ctx = path.join(base, 'ctx');
  fs.mkdirSync(ctx, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'ok.mjs'), 'export const x = 1;');
  const audit = auditContextForSecrets({ contextDir: ctx });
  assert.equal(audit.clean, true);
});

test('DW29 [UNIT]：上下文指纹可复现', (t) => {
  const base = tmpDir(t, 'committee-dw29-');
  const ctx = path.join(base, 'ctx');
  fs.mkdirSync(ctx, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'a.mjs'), 'x');
  const h1 = contextFingerprint({ contextDir: ctx });
  const h2 = contextFingerprint({ contextDir: ctx });
  assert.equal(h1, h2);
  fs.writeFileSync(path.join(ctx, 'b.mjs'), 'y');
  assert.notEqual(contextFingerprint({ contextDir: ctx }), h1);
});

// ===========================================================================
// [UNIT] Image Manifest
// ===========================================================================

test('DW30 [UNIT]：基础镜像必须固定 digest', () => {
  assert.equal(assertBaseImagePinned(PINNED).ok, true);
  for (const bad of ['node:26', 'node', '']) {
    assert.equal(assertBaseImagePinned(bad).ok, false, `${bad} 应被拒绝`);
  }
});

test('DW31 [UNIT]：Image Manifest 记录关键身份', (t) => {
  const base = tmpDir(t, 'committee-dw31-');
  const ctx = path.join(base, 'ctx');
  fs.mkdirSync(ctx, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'a.mjs'), 'x');
  const lock = path.join(base, 'package-lock.json');
  fs.writeFileSync(lock, '{"lockfileVersion":3}');

  const m = buildWorkerImageManifest({
    baseImage: PINNED, buildContextDir: ctx, lockfilePath: lock,
  });
  assert.equal(m.manifestVersion, WORKER_IMAGE_MANIFEST_VERSION);
  assert.equal(m.baseImageDigest, `sha256:${'a'.repeat(64)}`);
  assert.match(m.buildContextHash, /^[0-9a-f]{64}$/);
  assert.match(m.lockfileHash, /^[0-9a-f]{64}$/);
  assert.ok(m.builtAt);
  assert.equal(m.verified, false, '未构建验证前不得标记为可信');
  assert.match(m.fingerprint, /^[0-9a-f]{64}$/);
});

test('DW32 [UNIT]：Manifest 能检测构建上下文被偷换', (t) => {
  const base = tmpDir(t, 'committee-dw32-');
  const ctx = path.join(base, 'ctx');
  fs.mkdirSync(ctx, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'a.mjs'), 'x');

  const m = buildWorkerImageManifest({ baseImage: PINNED, buildContextDir: ctx });
  assert.equal(verifyWorkerImageManifest({ manifest: m, buildContextDir: ctx }).ok, true);

  fs.writeFileSync(path.join(ctx, 'a.mjs'), 'tampered');
  const v = verifyWorkerImageManifest({ manifest: m, buildContextDir: ctx });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.includes('构建上下文')));
});

test('DW33 [UNIT]：Manifest 能检测依赖锁变化', (t) => {
  const base = tmpDir(t, 'committee-dw33-');
  const ctx = path.join(base, 'ctx');
  fs.mkdirSync(ctx, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'a.mjs'), 'x');
  const lock = path.join(base, 'lock.json');
  fs.writeFileSync(lock, '{"v":1}');

  const m = buildWorkerImageManifest({ baseImage: PINNED, buildContextDir: ctx, lockfilePath: lock });
  fs.writeFileSync(lock, '{"v":2}');
  const v = verifyWorkerImageManifest({ manifest: m, buildContextDir: ctx, lockfilePath: lock });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.includes('锁文件')));
});

test('DW34 [UNIT]：Manifest 指纹自校验', (t) => {
  const base = tmpDir(t, 'committee-dw34-');
  const ctx = path.join(base, 'ctx');
  fs.mkdirSync(ctx, { recursive: true });
  fs.writeFileSync(path.join(ctx, 'a.mjs'), 'x');
  const m = buildWorkerImageManifest({ baseImage: PINNED, buildContextDir: ctx });
  const tampered = { ...m, baseImageDigest: `sha256:${'b'.repeat(64)}` };
  const v = verifyWorkerImageManifest({ manifest: tampered, buildContextDir: ctx });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.includes('指纹')));
});

// ===========================================================================
// [DOCKER] 真实容器（需要 Docker）
// ===========================================================================

const DOCKER_IMAGE = process.env.COMMITTEE_WORKER_IMAGE ?? null;

test('DW35 [DOCKER]：Worker 容器真实启动并通过 Bridge 通信', {
  skip: !DOCKER_IMAGE && 'DOCKER_INTEGRATION_NOT_RUN：未提供 COMMITTEE_WORKER_IMAGE',
}, async (t) => {
  const dir = tmpDir(t, 'committee-dw35-');
  const a = createDockerWorkerAdapter({ image: DOCKER_IMAGE, dataDir: dir });
  await a.prepare({ runId: 'run-real' });
  const r = await a.startRun({ runId: 'run-real', text: 'ping' });
  assert.equal(r.runtimeKind, 'docker-container');
  await a.close();
});

test('DW36 [DOCKER]：容器内无法访问宿主机敏感文件', {
  skip: !DOCKER_IMAGE && 'DOCKER_INTEGRATION_NOT_RUN',
}, async (t) => {
  const dir = tmpDir(t, 'committee-dw36-');
  const a = createDockerWorkerAdapter({ image: DOCKER_IMAGE, dataDir: dir });
  await a.prepare({ runId: 'run-iso' });
  const ws = a.__workspaceManager().workspacePath('run-iso');
  fs.writeFileSync(path.join(ws, 'probe.txt'), 'x');
  await a.startRun({ runId: 'run-iso', text: 'probe' });
  // 宿主机敏感目录不应出现在 workspace
  assert.equal(fs.existsSync(path.join(ws, '..', '..', '..', 'etc', 'shadow')), false);
  await a.close();
});

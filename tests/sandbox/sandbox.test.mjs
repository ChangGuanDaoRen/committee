// Sandbox 测试（POC-07）。
//
// 必须区分：合同/策略/Test Provider 测试（本文件）
// 与真实 Docker 集成测试（DOCKER_INTEGRATION_NOT_RUN，本机无 Docker）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateProviderContract, isOsIsolated, assertOsIsolated, ISOLATION_LEVELS,
} from '../../src/runtime/sandbox/sandbox-contract.mjs';
import {
  validateSandboxRequest, buildDockerArgs, DEFAULT_RESOURCE_LIMITS,
  FORBIDDEN_MOUNT_PATTERNS,
} from '../../src/runtime/sandbox/sandbox-policy.mjs';
import { createTestSandboxProvider } from '../../src/runtime/sandbox/providers/test-sandbox-provider.mjs';
import { createDockerSandboxProvider } from '../../src/runtime/sandbox/providers/docker-sandbox-provider.mjs';
import { createSandboxRegistry } from '../../src/runtime/sandbox/sandbox-registry.mjs';
import { inspectSandboxEnvironment } from '../../src/runtime/sandbox/sandbox-inspector.mjs';

// ---- 合同 ----

test('SB1：Test Provider 满足合同', () => {
  const p = createTestSandboxProvider();
  assert.equal(validateProviderContract(p).ok, true);
});

test('SB2：缺方法的 Provider 被识别', () => {
  const r = validateProviderContract({ describeCapabilities() {} });
  assert.equal(r.ok, false);
  assert.ok(r.problems.length >= 5);
});

test('SB3：Test Provider 不被认为是 OS 隔离', () => {
  const p = createTestSandboxProvider();
  assert.equal(isOsIsolated(p.describeCapabilities()), false);
  assert.throws(() => assertOsIsolated(p.describeCapabilities()),
    (e) => e.code === 'SANDBOX_PRODUCTION_REQUIRES_ISOLATION');
});

test('SB4：Docker Provider 声明 os-container', () => {
  const p = createDockerSandboxProvider();
  const caps = p.describeCapabilities();
  assert.equal(caps.isolationLevel, 'os-container');
  assert.equal(isOsIsolated(caps), true);
  assert.equal(caps.testOnly, false);
});

// ---- 策略 ----

test('SB5：合法请求通过', () => {
  const r = validateSandboxRequest({ networkMode: 'none', mounts: [], resourceLimits: {} });
  assert.equal(r.ok, true);
  assert.equal(r.networkMode, 'none');
});

test('SB6：非 none 网络被拒绝', () => {
  for (const mode of ['host', 'bridge', 'default']) {
    assert.throws(() => validateSandboxRequest({ networkMode: mode }),
      (e) => e.code === 'SANDBOX_NETWORK_NOT_ALLOWED', `${mode} 应被拒绝`);
  }
});

test('SB7：privileged 被拒绝', () => {
  assert.throws(() => validateSandboxRequest({ privileged: true }),
    (e) => e.code === 'SANDBOX_PRIVILEGED_FORBIDDEN');
});

test('SB8：添加 capabilities 被拒绝', () => {
  assert.throws(() => validateSandboxRequest({ capAdd: ['SYS_ADMIN'] }),
    (e) => e.code === 'SANDBOX_POLICY_VIOLATION');
});

test('SB9：危险挂载被拒绝', () => {
  const dangerous = [
    '/var/run/docker.sock',
    '/home/user/.ssh/id_rsa',
    '/root/.aws/credentials',
    'C:\\Users\\me\\AppData\\Local\\x',
    'C:\\',
    '/',
    'C:\\tools\\my-agent\\data\\x',
    'C:\\tools\\my-agent\\members\\m1',
  ];
  for (const hostPath of dangerous) {
    assert.throws(() => validateSandboxRequest({
      mounts: [{ hostPath, containerPath: '/x', readOnly: true }],
    }), (e) => e.code === 'SANDBOX_FORBIDDEN_MOUNT', `${hostPath} 应被拒绝`);
  }
});

test('SB10：非 per-run 目录的可写挂载被拒绝', () => {
  assert.throws(() => validateSandboxRequest({
    mounts: [{ hostPath: 'C:/central', containerPath: '/x', readOnly: false }],
  }), (e) => e.code === 'SANDBOX_WRITABLE_MOUNT_FORBIDDEN');
});

test('SB11：per-run 目录可写挂载被允许', () => {
  const runRoot = 'C:/tmp/run-1';
  const r = validateSandboxRequest({
    mounts: [{ hostPath: runRoot, containerPath: '/run', readOnly: false }],
    writableRunRoot: runRoot,
  });
  assert.equal(r.ok, true);
});

test('SB12：资源限制范围校验', () => {
  assert.throws(() => validateSandboxRequest({ resourceLimits: { memoryMb: 8 } }),
    (e) => e.code === 'SANDBOX_POLICY_VIOLATION');
  assert.throws(() => validateSandboxRequest({ resourceLimits: { memoryMb: 99999 } }));
  assert.throws(() => validateSandboxRequest({ resourceLimits: { cpus: 0 } }));
  assert.throws(() => validateSandboxRequest({ resourceLimits: { pidsLimit: 1 } }));
});

test('SB13：Docker 参数包含全部安全开关', () => {
  const args = buildDockerArgs({ image: 'node:26-alpine', limits: {} });
  const has = (flag, value) => {
    const i = args.indexOf(flag);
    return i >= 0 && (value === undefined || args[i + 1] === value);
  };
  assert.ok(has('--network', 'none'), 'network none');
  assert.ok(args.includes('--read-only'), 'read-only root');
  assert.ok(has('--cap-drop', 'ALL'), 'cap-drop ALL');
  assert.ok(has('--security-opt', 'no-new-privileges'), 'no-new-privileges');
  assert.ok(has('--pids-limit'), 'pids-limit');
  assert.ok(has('--memory'), 'memory');
  assert.ok(has('--cpus'), 'cpus');
  assert.ok(has('--user', '1000:1000'), 'non-root user');
  // tmpfs 必须 noexec,nosuid
  const tmpfs = args[args.indexOf('--tmpfs') + 1];
  assert.ok(tmpfs.includes('noexec'), 'tmpfs noexec');
  assert.ok(tmpfs.includes('nosuid'), 'tmpfs nosuid');
  // 不得出现 privileged
  assert.equal(args.includes('--privileged'), false);
  // 不得挂载 docker socket
  assert.equal(args.some((a) => a.includes('docker.sock')), false);
});

test('SB14：默认资源限制存在', () => {
  assert.ok(DEFAULT_RESOURCE_LIMITS.memoryMb > 0);
  assert.ok(DEFAULT_RESOURCE_LIMITS.cpus > 0);
  assert.ok(DEFAULT_RESOURCE_LIMITS.pidsLimit > 0);
});

// ---- Test Provider 生命周期 ----

test('SB15：Test Provider 完整生命周期', async () => {
  const p = createTestSandboxProvider();
  const prep = await p.prepareSandbox({ networkMode: 'none' });
  assert.equal(prep.status, 'prepared');

  await p.startSandbox({ sandboxId: prep.sandboxId });
  const inspected = await p.inspectSandbox({ sandboxId: prep.sandboxId });
  assert.equal(inspected.status, 'running');

  await p.sendInput({ sandboxId: prep.sandboxId, input: 'hello' });
  const out = await p.readOutput({ sandboxId: prep.sandboxId });
  assert.equal(out.output, 'hello');

  await p.cancelSandbox({ sandboxId: prep.sandboxId });
  assert.equal((await p.inspectSandbox({ sandboxId: prep.sandboxId })).status, 'cancelled');

  await p.destroySandbox({ sandboxId: prep.sandboxId });
  await assert.rejects(() => p.inspectSandbox({ sandboxId: prep.sandboxId }),
    (e) => e.code === 'SANDBOX_NOT_FOUND');
});

test('SB16：未启动时发送输入被拒绝', async () => {
  const p = createTestSandboxProvider();
  const prep = await p.prepareSandbox({ networkMode: 'none' });
  await assert.rejects(() => p.sendInput({ sandboxId: prep.sandboxId, input: 'x' }),
    (e) => e.code === 'SANDBOX_NOT_STARTED');
});

test('SB17：Test Provider 诚实报告无 OS 隔离', async () => {
  const p = createTestSandboxProvider();
  const v = await p.verifyIsolation();
  assert.equal(v.osIsolated, false);
  assert.equal(v.isolationLevel, 'process');
  assert.equal(v.checks.networkIsolated, false);
  assert.equal(v.checks.filesystemIsolated, false);
});

// ---- Registry ----

test('SB18：生产 Registry 拒绝 Test Provider', () => {
  const reg = createSandboxRegistry({ allowTestProviders: false });
  assert.throws(() => reg.register(createTestSandboxProvider()),
    (e) => e.code === 'SANDBOX_TEST_ONLY_PROVIDER');
});

test('SB19：test_only Registry 允许 Test Provider', () => {
  const reg = createSandboxRegistry({ allowTestProviders: true });
  const caps = reg.register(createTestSandboxProvider());
  assert.equal(caps.providerId, 'test-sandbox');
});

test('SB20：重复注册被拒绝', () => {
  const reg = createSandboxRegistry({ allowTestProviders: true });
  reg.register(createTestSandboxProvider());
  assert.throws(() => reg.register(createTestSandboxProvider()),
    (e) => e.code === 'SANDBOX_POLICY_VIOLATION');
});

test('SB21：resolveForProduction 拒绝 Test Provider', async () => {
  const reg = createSandboxRegistry({ allowTestProviders: true });
  reg.register(createTestSandboxProvider());
  await assert.rejects(() => reg.resolveForProduction('test-sandbox'),
    (e) => e.code === 'SANDBOX_TEST_ONLY_PROVIDER');
});

test('SB22：Docker 不可用时 resolveForProduction fail-closed', async () => {
  const reg = createSandboxRegistry({ allowTestProviders: true });
  reg.register(createDockerSandboxProvider());
  // 本机无 Docker → 必须拒绝，不能假装可用
  await assert.rejects(() => reg.resolveForProduction('docker-sandbox'),
    (e) => e.code === 'SANDBOX_ISOLATION_UNVERIFIED');
});

// ---- 环境诊断 ----

test('SB23：环境诊断如实报告 Docker 不可用', async () => {
  const env = await inspectSandboxEnvironment();
  // 本机无 Docker：必须报告 unavailable 且 osIsolationAvailable=false
  if (!env.dockerAvailable) {
    assert.equal(env.osIsolationAvailable, false);
    assert.equal(env.verdict, 'os-isolation-unavailable');
    assert.ok(env.note.includes('fail-closed'));
  }
});

test('SB24：Test Provider 不因存在而被当作 OS 隔离可用', async () => {
  const env = await inspectSandboxEnvironment();
  assert.equal(env.testProviderOsIsolated, false);
  // 即使 test provider 可用，osIsolationAvailable 也不能因此变 true
  assert.equal(env.osIsolationAvailable, Boolean(
    env.dockerAvailable && env.dockerIsolation?.verified,
  ));
});

test('SB25：Docker Provider 参数不含 shell 拼接', async () => {
  // 用注入的 exec 捕获调用，确认是 execFile 风格（argv 数组，无 shell）
  const calls = [];
  const fakeExec = async (cmd, args) => {
    calls.push({ cmd, args });
    return { stdout: 'x', stderr: '' };
  };
  const p = createDockerSandboxProvider({ exec: fakeExec });
  await p.inspectHost();
  assert.equal(calls.length, 1);
  assert.ok(Array.isArray(calls[0].args), '必须以 argv 数组传参，不经过 shell');
  assert.equal(calls[0].args[0], 'version');
});

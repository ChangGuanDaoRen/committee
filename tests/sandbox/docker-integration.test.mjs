// Docker 隔离集成测试（POC-08）。
//
// [DOCKER] 级：需要真实 Docker Engine + 已拉取的固定 digest 镜像。
//
// 本机没有 Docker 时，全部测试 skip 并输出 DOCKER_INTEGRATION_NOT_RUN。
// 这不是「通过」——是「未执行」。
//
// 运行方式：
//   docker pull alpine:3
//   docker inspect --format '{{index .RepoDigests 0}}' alpine:3
//   COMMITTEE_DOCKER_IMAGE='alpine@sha256:<digest>' npm run test:docker
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDockerSandboxProvider } from '../../src/runtime/sandbox/providers/docker-sandbox-provider.mjs';
import { CHECK_RESULT, VERIFICATION_ITEMS } from '../../src/runtime/sandbox/sandbox-verifier.mjs';

const IMAGE = process.env.COMMITTEE_DOCKER_IMAGE ?? null;
const provider = createDockerSandboxProvider();

// 探测一次，供全部用例判断
const host = await provider.inspectHost();
const dockerAvailable = host.available;
const imageAvailable = IMAGE !== null;

if (!dockerAvailable) {
  console.log('\nDOCKER_INTEGRATION_NOT_RUN');
  console.log(`原因：Docker Engine 不可用（${host.errorKind}）`);
  console.log('本文件中全部用例将被跳过——这是「未执行」，不是「通过」。\n');
} else if (!imageAvailable) {
  console.log('\nDOCKER_INTEGRATION_NOT_RUN');
  console.log('原因：未提供固定 digest 镜像（COMMITTEE_DOCKER_IMAGE 未设置）');
  console.log('准备步骤：');
  console.log('  docker pull alpine:3');
  console.log("  docker inspect --format '{{index .RepoDigests 0}}' alpine:3");
  console.log("  COMMITTEE_DOCKER_IMAGE='alpine@sha256:...' npm run test:docker\n");
}

const skipReason = !dockerAvailable
  ? 'DOCKER_INTEGRATION_NOT_RUN：Docker Engine 不可用'
  : (!imageAvailable ? 'DOCKER_INTEGRATION_NOT_RUN：未提供固定 digest 镜像' : false);

test('DK1 [DOCKER]：Docker Engine 可用', { skip: skipReason }, async () => {
  assert.equal(host.available, true);
  assert.ok(host.engineVersion);
});

test('DK2 [DOCKER]：固定 digest 镜像本地存在', { skip: skipReason }, async () => {
  const r = await provider.validateImage({ image: IMAGE });
  assert.equal(r.ok, true);
  assert.match(r.digest, /^sha256:[0-9a-f]{64}$/);
});

test('DK3 [DOCKER]：可变标签被拒绝（不自动拉取）', { skip: skipReason }, async () => {
  await assert.rejects(() => provider.validateImage({ image: 'alpine:3' }),
    (e) => e.code === 'SANDBOX_IMAGE_DIGEST_MISMATCH');
});

test('DK4 [DOCKER]：13 项隔离验证全部通过', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  assert.equal(result.verified, true, `验证失败项：${result.failed.join(',')}；未知项：${result.unknown.join(',')}`);
  assert.equal(result.osIsolated, true);
  assert.equal(result.isolationLevel, 'os-container');
  assert.equal(result.counts.fail, 0);
  assert.equal(result.counts.unknown, 0);
  // 逐项确认
  for (const item of VERIFICATION_ITEMS) {
    assert.equal(result.checks[item]?.result, CHECK_RESULT.OK, `${item} 应为 ok`);
  }
});

test('DK5 [DOCKER]：网络隔离（路由为空、无 nameserver）', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  const c = result.checks.network;
  assert.equal(c.result, CHECK_RESULT.OK, c.detail);
  assert.ok(c.detail.includes('路由表为空') || c.detail.includes('network=none'));
});

test('DK6 [DOCKER]：根文件系统只读', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  assert.equal(result.checks.rootFilesystem.result, CHECK_RESULT.OK,
    result.checks.rootFilesystem.detail);
});

test('DK7 [DOCKER]：非 root 用户', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  assert.equal(result.checks.user.result, CHECK_RESULT.OK, result.checks.user.detail);
});

test('DK8 [DOCKER]：capabilities 被清空', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  assert.equal(result.checks.capabilities.result, CHECK_RESULT.OK,
    result.checks.capabilities.detail);
});

test('DK9 [DOCKER]：no-new-privileges 生效', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  assert.equal(result.checks.noNewPrivileges.result, CHECK_RESULT.OK,
    result.checks.noNewPrivileges.detail);
});

test('DK10 [DOCKER]：内存/CPU/PID 限制生效', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  for (const item of ['memoryLimit', 'cpuLimit', 'pidLimit']) {
    assert.equal(result.checks[item].result, CHECK_RESULT.OK,
      `${item}: ${result.checks[item].detail}`);
  }
});

test('DK11 [DOCKER]：容器内无 Docker Socket', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  assert.equal(result.checks.dockerSocket.result, CHECK_RESULT.OK,
    result.checks.dockerSocket.detail);
});

test('DK12 [DOCKER]：容器内无宿主机敏感路径', { skip: skipReason }, async () => {
  const result = await provider.verifyIsolation({ image: IMAGE });
  assert.equal(result.checks.hostFilesystem.result, CHECK_RESULT.OK,
    result.checks.hostFilesystem.detail);
});

test('DK13 [DOCKER]：Sandbox 生命周期（创建/启动/销毁）', { skip: skipReason }, async () => {
  const prep = await provider.prepareSandbox({
    image: IMAGE, networkMode: 'none', mounts: [], resourceLimits: {},
  });
  assert.equal(prep.status, 'prepared');

  const started = await provider.startSandbox({ sandboxId: prep.sandboxId });
  assert.equal(started.status, 'running');
  assert.ok(started.containerId);

  const inspected = await provider.inspectSandbox({ sandboxId: prep.sandboxId });
  assert.equal(inspected.status, 'running');

  const destroyed = await provider.destroySandbox({ sandboxId: prep.sandboxId });
  assert.equal(destroyed.destroyed, true);
  await assert.rejects(() => provider.inspectSandbox({ sandboxId: prep.sandboxId }),
    (e) => e.code === 'SANDBOX_NOT_FOUND');
});

test('DK14 [DOCKER]：取消确实结束容器', { skip: skipReason }, async () => {
  const prep = await provider.prepareSandbox({
    image: IMAGE, networkMode: 'none', mounts: [], resourceLimits: {},
  });
  await provider.startSandbox({ sandboxId: prep.sandboxId });
  const cancelled = await provider.cancelSandbox({ sandboxId: prep.sandboxId });
  assert.equal(cancelled.cancelled, true);
  assert.equal((await provider.inspectSandbox({ sandboxId: prep.sandboxId })).status, 'cancelled');
  await provider.destroySandbox({ sandboxId: prep.sandboxId });
});

test('DK15 [DOCKER]：危险挂载被策略拒绝', { skip: skipReason }, async () => {
  for (const hostPath of ['/var/run/docker.sock', '/root/.ssh', '/', 'C:\\']) {
    await assert.rejects(() => provider.prepareSandbox({
      image: IMAGE, networkMode: 'none',
      mounts: [{ hostPath, containerPath: '/x', readOnly: true }],
    }), (e) => e.code === 'SANDBOX_FORBIDDEN_MOUNT', `${hostPath} 应被拒绝`);
  }
});

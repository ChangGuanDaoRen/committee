// Sandbox 环境诊断（POC-07）。
//
// 用于 Security Center 与 `security:status`：如实报告当前是否具备
// OS 级隔离能力，不伪造。

import { createDockerSandboxProvider } from './providers/docker-sandbox-provider.mjs';
import { createTestSandboxProvider } from './providers/test-sandbox-provider.mjs';
import { isOsIsolated } from './sandbox-contract.mjs';

/**
 * 探测宿主 Sandbox 能力。
 *
 * @param {object} [options]
 * @param {object} [options.dockerProvider] 可注入（测试用）
 */
export async function inspectSandboxEnvironment({ dockerProvider = null } = {}) {
  const docker = dockerProvider ?? createDockerSandboxProvider();
  const test = createTestSandboxProvider();

  const host = await docker.inspectHost();
  const dockerCaps = docker.describeCapabilities();
  const testCaps = test.describeCapabilities();

  let dockerIsolation = null;
  if (host.available) {
    dockerIsolation = await docker.verifyIsolation();
  }

  const osIsolationAvailable = Boolean(
    host.available
    && isOsIsolated(dockerCaps)
    && dockerIsolation?.verified === true
    && dockerIsolation?.osIsolated === true,
  );

  return {
    dockerAvailable: host.available,
    dockerEngineVersion: host.engineVersion ?? null,
    dockerErrorKind: host.errorKind ?? null,
    dockerIsolation: dockerIsolation
      ? { verified: dockerIsolation.verified, checks: dockerIsolation.checks }
      : null,
    testProviderAvailable: true,
    testProviderOsIsolated: isOsIsolated(testCaps),
    osIsolationAvailable,
    // 明确结论
    verdict: osIsolationAvailable
      ? 'os-isolated-available'
      : 'os-isolation-unavailable',
    note: osIsolationAvailable
      ? 'Docker Engine 可用且隔离探测通过'
      : '本机无可用 OS 级隔离：生产 Runtime 必须 fail-closed',
  };
}

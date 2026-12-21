// Test Sandbox Provider（POC-07）。
//
// **这不是 OS 级隔离。** 它只用于合同测试与 test_only 演示。
// `isolationLevel: 'process'`，且 `testOnly: true`，生产模式会被拒绝。
//
// 明确诚实：它不提供文件系统、网络或进程隔离。

import crypto from 'node:crypto';
import { sandboxError, SANDBOX_ERROR } from '../sandbox-errors.mjs';
import { validateSandboxRequest } from '../sandbox-policy.mjs';

export const TEST_SANDBOX_PROVIDER_ID = 'test-sandbox';

/**
 * 创建 Test Sandbox Provider。
 */
export function createTestSandboxProvider({ now = () => Date.now() } = {}) {
  /** sandboxId → { request, status, events, output, artifacts } */
  const sandboxes = new Map();
  let closed = false;

  return {
    providerId: TEST_SANDBOX_PROVIDER_ID,
    testOnly: true,

    describeCapabilities() {
      return {
        providerId: TEST_SANDBOX_PROVIDER_ID,
        providerVersion: '1.0.0',
        // 诚实声明：这不是 OS 级隔离
        isolationLevel: 'process',
        osIsolated: false,
        testOnly: true,
        supportsNetworkNone: true,
        supportsReadOnlyRoot: true,
        supportsCapDrop: true,
        supportsResourceLimits: true,
        supportsMounts: true,
      };
    },

    async inspectHost() {
      return {
        available: true,
        engine: 'test',
        engineVersion: 'test-1.0.0',
        // 明确说明这是测试环境
        note: 'Test Provider：无真实 OS 隔离',
      };
    },

    async validateImage({ image }) {
      if (typeof image !== 'string' || image === '') {
        throw sandboxError(SANDBOX_ERROR.IMAGE_MISSING, '必须提供 image');
      }
      return { ok: true, image, digest: `test-digest-${image}` };
    },

    async prepareSandbox(request) {
      validateSandboxRequest(request);
      const sandboxId = `tsb-${crypto.randomBytes(8).toString('hex')}`;
      sandboxes.set(sandboxId, {
        sandboxId,
        request,
        status: 'prepared',
        events: [],
        output: '',
        artifacts: [],
        createdAt: now(),
      });
      return { sandboxId, status: 'prepared' };
    },

    async startSandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      if (s.status === 'running') {
        throw sandboxError(SANDBOX_ERROR.SANDBOX_ALREADY_STARTED, `Sandbox 已启动：${sandboxId}`);
      }
      s.status = 'running';
      s.startedAt = now();
      s.events.push({ kind: 'started', at: s.startedAt });
      return { sandboxId, status: 'running' };
    },

    async sendInput({ sandboxId, input }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      if (s.status !== 'running') {
        throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_STARTED, `Sandbox 未运行：${sandboxId}`);
      }
      s.events.push({ kind: 'input', at: now() });
      s.output += String(input ?? '');
      return { accepted: true };
    },

    async readOutput({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      return { output: s.output };
    },

    async cancelSandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      s.status = 'cancelled';
      s.events.push({ kind: 'cancelled', at: now() });
      return { cancelled: true, status: 'cancelled' };
    },

    async inspectSandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      return {
        sandboxId,
        status: s.status,
        eventCount: s.events.length,
        createdAt: s.createdAt,
        startedAt: s.startedAt ?? null,
      };
    },

    async collectArtifacts({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) throw sandboxError(SANDBOX_ERROR.SANDBOX_NOT_FOUND, `Sandbox 不存在：${sandboxId}`);
      return { artifacts: s.artifacts };
    },

    async destroySandbox({ sandboxId }) {
      const s = sandboxes.get(sandboxId);
      if (!s) return { destroyed: false, reason: 'not found' };
      s.status = 'destroyed';
      sandboxes.delete(sandboxId);
      return { destroyed: true };
    },

    /**
     * 运行时验证隔离能力。
     *
     * Test Provider 必须**诚实地报告它没有 OS 隔离**。
     */
    async verifyIsolation() {
      return {
        osIsolated: false,
        isolationLevel: 'process',
        verified: true,
        checks: {
          networkIsolated: false,
          filesystemIsolated: false,
          processIsolated: false,
        },
        note: 'Test Provider 仅用于合同测试，不提供 OS 级隔离',
      };
    },

    close() { closed = true; sandboxes.clear(); },
    __isClosedForTests() { return closed; },
    __sandboxesForTests() { return sandboxes; },
  };
}

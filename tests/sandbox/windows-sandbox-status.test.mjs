// Windows 原生沙箱就绪探测测试（POC-11）。
//
// 只测「探测与判定逻辑」：真正做过的事（AppContainer 探针）写死为已验证判据，
// 未验证判据保持 unknown → 不允许声称 verified。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  probeWindowsSandbox, isNativeSandboxVerified,
  WINDOWS_SANDBOX_READINESS, VERIFIED_CRITERIA, UNVERIFIED_CRITERIA,
} from '../../src/runtime/sandbox/windows/windows-sandbox-status.mjs';

test('WS1：非 Windows 平台返回 not_verified，不假装可用', () => {
  const p = probeWindowsSandbox({ platform: 'linux' });
  assert.equal(p.isWindows, false);
  assert.equal(p.readiness, WINDOWS_SANDBOX_READINESS.NOT_VERIFIED);
  assert.equal(isNativeSandboxVerified(p), false);
});

test('WS2：当前平台探测返回 real 字段', () => {
  const p = probeWindowsSandbox();
  assert.equal(typeof p.isWindows, 'boolean');
  if (process.platform === 'win32') {
    assert.equal(p.isWindows, true);
    assert.ok(p.build, '应探测到 Windows 构建号');
    assert.equal(typeof p.toolchain.available, 'boolean');
    assert.equal(typeof p.pocSourcePresent, 'boolean');
  }
});

test('WS3：只要还有未验证判据，就不得判定 verified', () => {
  const p = probeWindowsSandbox();
  assert.ok(Array.isArray(p.unverifiedCriteria));
  assert.ok(UNVERIFIED_CRITERIA.length > 0);
  assert.equal(isNativeSandboxVerified(p), false);
  assert.notEqual(p.readiness, WINDOWS_SANDBOX_READINESS.VERIFIED);
  // 已实测的判据要如实标注
  assert.equal(VERIFIED_CRITERIA.networkDeniedByDefault, true);
  assert.equal(VERIFIED_CRITERIA.sensitiveFileReadDenied, true);
});

test('WS4：isNativeSandboxVerified 只有在 verified 且无未验证项时为真', () => {
  assert.equal(isNativeSandboxVerified({ readiness: 'verified', unverifiedCriteria: [] }), true);
  assert.equal(isNativeSandboxVerified({ readiness: 'verified', unverifiedCriteria: ['x'] }), false);
  assert.equal(isNativeSandboxVerified({ readiness: 'partially_verified', unverifiedCriteria: [] }), false);
  assert.equal(isNativeSandboxVerified(null), false);
});

// Sandbox 验证器测试（POC-08）。
//
// 重点：证明「探测失败不会误判为安全」。
// 这些是 [UNIT] 测试（解析逻辑），真实 Docker 验证见 sandbox-docker.integration.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHECK_RESULT, VERIFICATION_ITEMS,
  parseNetworkProbe, parseReadonlyProbe, parseUserProbe, parseCapProbe,
  parseNnpProbe, parseMemoryProbe, parseCpuProbe, parsePidProbe,
  parseDockerSocketProbe, parseHostFsProbe, summarizeVerification,
  assertPinnedImageDigest,
} from '../../src/runtime/sandbox/sandbox-verifier.mjs';

// ---- 镜像 digest ----

test('SV1：固定 digest 被接受', () => {
  const digest = 'a'.repeat(64);
  const r = assertPinnedImageDigest(`alpine@sha256:${digest}`);
  assert.equal(r.digest, `sha256:${digest}`);
});

test('SV2：可变标签被拒绝', () => {
  for (const bad of ['alpine', 'alpine:3', 'alpine:latest', 'ubuntu:22.04', '']) {
    assert.throws(() => assertPinnedImageDigest(bad),
      (e) => ['SANDBOX_IMAGE_DIGEST_MISMATCH', 'SANDBOX_IMAGE_MISSING'].includes(e.code),
      `${bad} 应被拒绝`);
  }
});

test('SV3：digest 长度不足被拒绝', () => {
  assert.throws(() => assertPinnedImageDigest('alpine@sha256:abc'),
    (e) => e.code === 'SANDBOX_IMAGE_DIGEST_MISMATCH');
});

// ---- 网络（关键：不能因探测失败判定成功） ----

test('SV4：路由为空且无 nameserver → OK', () => {
  const stdout = [
    'ROUTE_BEGIN',
    'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
    'ROUTE_END',
    'RESOLV_BEGIN',
    'RESOLV_END',
  ].join('\n');
  const r = parseNetworkProbe(stdout);
  assert.equal(r.result, CHECK_RESULT.OK);
});

test('SV5：仍有路由 → FAIL', () => {
  const stdout = [
    'ROUTE_BEGIN',
    'Iface\tDestination\tGateway',
    'eth0\t00000000\t0100000A',
    'ROUTE_END',
    'RESOLV_BEGIN',
    'nameserver 8.8.8.8',
    'RESOLV_END',
  ].join('\n');
  const r = parseNetworkProbe(stdout);
  assert.equal(r.result, CHECK_RESULT.FAIL);
});

test('SV6：路由为空但有 nameserver → FAIL（DNS 未隔离）', () => {
  const stdout = [
    'ROUTE_BEGIN', 'Iface\tDestination', 'ROUTE_END',
    'RESOLV_BEGIN', 'nameserver 10.0.0.1', 'RESOLV_END',
  ].join('\n');
  const r = parseNetworkProbe(stdout);
  assert.equal(r.result, CHECK_RESULT.FAIL);
  assert.ok(r.detail.includes('nameserver'));
});

test('SV7：路由表不可读 → UNKNOWN（不能算成功）', () => {
  const stdout = 'ROUTE_BEGIN\nROUTE_UNREADABLE\nROUTE_END\nRESOLV_BEGIN\nRESOLV_END';
  const r = parseNetworkProbe(stdout);
  assert.equal(r.result, CHECK_RESULT.UNKNOWN);
});

test('SV8：输出不完整 → UNKNOWN', () => {
  assert.equal(parseNetworkProbe('garbage').result, CHECK_RESULT.UNKNOWN);
  assert.equal(parseNetworkProbe('').result, CHECK_RESULT.UNKNOWN);
});

test('SV9：resolv.conf 不可读 → UNKNOWN', () => {
  const stdout = 'ROUTE_BEGIN\nIface\tDest\nROUTE_END\nRESOLV_BEGIN\nRESOLV_UNREADABLE\nRESOLV_END';
  assert.equal(parseNetworkProbe(stdout).result, CHECK_RESULT.UNKNOWN);
});

// ---- 只读根 ----

test('SV10：只读根 → OK', () => {
  assert.equal(parseReadonlyProbe("touch: /probe: Read-only file system").result, CHECK_RESULT.OK);
});

test('SV11：根可写 → FAIL', () => {
  assert.equal(parseReadonlyProbe('WRITABLE').result, CHECK_RESULT.FAIL);
});

test('SV12：无错误输出 → UNKNOWN（不能算成功）', () => {
  assert.equal(parseReadonlyProbe('NO_ERROR_OUTPUT').result, CHECK_RESULT.UNKNOWN);
  assert.equal(parseReadonlyProbe('').result, CHECK_RESULT.UNKNOWN);
});

// ---- 用户 ----

test('SV13：非 root → OK', () => {
  assert.equal(parseUserProbe('1000').result, CHECK_RESULT.OK);
});

test('SV14：root → FAIL', () => {
  assert.equal(parseUserProbe('0').result, CHECK_RESULT.FAIL);
});

test('SV15：id 不可用 → UNKNOWN', () => {
  assert.equal(parseUserProbe('ID_UNAVAILABLE').result, CHECK_RESULT.UNKNOWN);
});

// ---- capability ----

test('SV16：CapEff=0 → OK', () => {
  assert.equal(parseCapProbe('CapEff:\t0000000000000000').result, CHECK_RESULT.OK);
});

test('SV17：仍有 capability → FAIL', () => {
  assert.equal(parseCapProbe('CapEff:\t00000000a80425fb').result, CHECK_RESULT.FAIL);
});

test('SV18：status 不可读 → UNKNOWN', () => {
  assert.equal(parseCapProbe('CAP_UNREADABLE').result, CHECK_RESULT.UNKNOWN);
});

// ---- no-new-privileges ----

test('SV19：NoNewPrivs=1 → OK', () => {
  assert.equal(parseNnpProbe('NoNewPrivs:\t1').result, CHECK_RESULT.OK);
});

test('SV20：NoNewPrivs=0 → FAIL', () => {
  assert.equal(parseNnpProbe('NoNewPrivs:\t0').result, CHECK_RESULT.FAIL);
});

test('SV21：字段缺失 → UNKNOWN', () => {
  assert.equal(parseNnpProbe('NNP_UNREADABLE').result, CHECK_RESULT.UNKNOWN);
});

// ---- 资源限制 ----

test('SV22：内存限制生效 → OK', () => {
  assert.equal(parseMemoryProbe(String(512 * 1024 * 1024), 512 * 1024 * 1024).result, CHECK_RESULT.OK);
});

test('SV23：内存 max → FAIL', () => {
  assert.equal(parseMemoryProbe('max').result, CHECK_RESULT.FAIL);
});

test('SV24：内存限制大于期望 → FAIL', () => {
  assert.equal(parseMemoryProbe(String(8 * 1024 * 1024 * 1024), 512 * 1024 * 1024).result, CHECK_RESULT.FAIL);
});

test('SV25：内存不可读 → UNKNOWN', () => {
  assert.equal(parseMemoryProbe('MEM_UNREADABLE').result, CHECK_RESULT.UNKNOWN);
});

test('SV26：CPU 限制生效 → OK', () => {
  assert.equal(parseCpuProbe('100000 100000', 1.0).result, CHECK_RESULT.OK);
});

test('SV27：CPU max → FAIL', () => {
  assert.equal(parseCpuProbe('max 100000').result, CHECK_RESULT.FAIL);
});

test('SV28：PID 限制生效 → OK', () => {
  assert.equal(parsePidProbe('128', 128).result, CHECK_RESULT.OK);
});

test('SV29：PID max → FAIL', () => {
  assert.equal(parsePidProbe('max').result, CHECK_RESULT.FAIL);
});

test('SV30：PID 限制大于期望 → FAIL', () => {
  assert.equal(parsePidProbe('4096', 128).result, CHECK_RESULT.FAIL);
});

// ---- Docker socket / 宿主机文件 ----

test('SV31：socket 不存在 → OK', () => {
  assert.equal(parseDockerSocketProbe('SOCKET_ABSENT').result, CHECK_RESULT.OK);
});

test('SV32：socket 可见 → FAIL', () => {
  assert.equal(parseDockerSocketProbe('SOCKET_PRESENT').result, CHECK_RESULT.FAIL);
});

test('SV33：宿主机敏感路径可见 → FAIL', () => {
  const out = 'EXISTS:/host\nEXISTS:/root/.ssh\nPROBE_DONE';
  const r = parseHostFsProbe(out);
  assert.equal(r.result, CHECK_RESULT.FAIL);
  assert.ok(r.detail.includes('/host'));
});

test('SV34：无敏感路径 → OK', () => {
  assert.equal(parseHostFsProbe('EXISTS:/home\nPROBE_DONE').result, CHECK_RESULT.OK);
});

test('SV35：探测未完成 → UNKNOWN', () => {
  assert.equal(parseHostFsProbe('EXISTS:/home').result, CHECK_RESULT.UNKNOWN);
});

// ---- 汇总（核心：unknown 阻止 verified） ----

test('SV36：全部 ok 才 verified', () => {
  const checks = {};
  for (const item of VERIFICATION_ITEMS) checks[item] = { result: CHECK_RESULT.OK, detail: 'x' };
  const s = summarizeVerification(checks);
  assert.equal(s.verified, true);
  assert.equal(s.osIsolated, true);
  assert.equal(s.isolationLevel, 'os-container');
});

test('SV37：任一 unknown → 不 verified', () => {
  const checks = {};
  for (const item of VERIFICATION_ITEMS) checks[item] = { result: CHECK_RESULT.OK, detail: 'x' };
  checks.network = { result: CHECK_RESULT.UNKNOWN, detail: '探测无效' };
  const s = summarizeVerification(checks);
  assert.equal(s.verified, false);
  assert.equal(s.osIsolated, false);
  assert.equal(s.isolationLevel, 'none');
  assert.deepEqual(s.unknown, ['network']);
  assert.ok(s.verdict.includes('无法确认'));
});

test('SV38：任一 fail → 不 verified', () => {
  const checks = {};
  for (const item of VERIFICATION_ITEMS) checks[item] = { result: CHECK_RESULT.OK, detail: 'x' };
  checks.user = { result: CHECK_RESULT.FAIL, detail: 'root' };
  const s = summarizeVerification(checks);
  assert.equal(s.verified, false);
  assert.deepEqual(s.failed, ['user']);
  assert.ok(s.verdict.includes('失败'));
});

test('SV39：验证项目清单固定 13 项', () => {
  assert.equal(VERIFICATION_ITEMS.length, 13);
  assert.ok(VERIFICATION_ITEMS.includes('network'));
  assert.ok(VERIFICATION_ITEMS.includes('dockerSocket'));
  assert.ok(VERIFICATION_ITEMS.includes('hostFilesystem'));
});

test('SV40：CHECK_RESULT 四态齐全', () => {
  assert.deepEqual(Object.values(CHECK_RESULT).sort(), ['fail', 'ok', 'skipped', 'unknown']);
});

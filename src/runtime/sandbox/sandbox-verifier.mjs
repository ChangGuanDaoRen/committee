// Docker 隔离验证器（POC-08）。
//
// POC-07 缺陷：verifyIsolation() 只做 3 项检查，且
//   - 用 `ping` 是否存在来判断网络隔离 → 缺 ping 就误判成功
//   - 命令失败就推断安全属性成立 → 误报
//   - 用 `alpine:3` 可变标签 → 不是可信身份依据
//
// 本模块的判据设计原则：
//   1. 每项检查必须能区分「属性成立」与「探测本身失败」。
//   2. 探测失败 → 记 `unknown`，绝不记 `ok`。
//   3. 只有全部项目 `ok` 才能 `verified: true`。
//   4. 镜像必须固定 digest，且禁止自动拉取。

import { sandboxError, SANDBOX_ERROR } from './sandbox-errors.mjs';

/** 单项检查结果。 */
export const CHECK_RESULT = Object.freeze({
  OK: 'ok',
  FAIL: 'fail',
  UNKNOWN: 'unknown',
  SKIPPED: 'skipped',
});

/** 验证项目清单（顺序固定，便于比对）。 */
export const VERIFICATION_ITEMS = Object.freeze([
  'engine', 'imageIdentity', 'network', 'rootFilesystem', 'user',
  'capabilities', 'noNewPrivileges', 'memoryLimit', 'cpuLimit',
  'pidLimit', 'mounts', 'dockerSocket', 'hostFilesystem',
]);

/**
 * 探测脚本设计说明（为什么不能用 ping 判断网络）。
 *
 * 正确做法：让容器内**已知存在**的程序去尝试建立连接，并区分三类结果：
 *   - 连接被拒绝 / 不可达 / 无路由  → 网络确实隔离
 *   - 连接成功                      → 网络未隔离
 *   - 程序不存在 / 超时 / 命令失败   → 探测无效（unknown）
 *
 * 使用 Node 的 net 模块不可行（镜像里未必有 node）。改用
 * `/bin/sh` 的 `/dev/tcp` 特性在支持它的 shell 里探测，并显式检查
 * shell 是否支持；不支持则记 unknown 而不是成功。
 *
 * 但 /dev/tcp 是 bash 特性，alpine 的 sh（busybox）不支持。
 * 因此采用更可靠的办法：**用容器内的 TCP 连接工具是否存在来判断探测有效性**，
 * 并且额外用一个「无网络的容器内 DNS 查询」作为第二判据。
 *
 * 最终方案（见 buildNetworkProbeScript）：用 `ip route` / `/proc/net/route`
 * 检查路由表为空 —— 这是 --network none 的直接、可验证后果，
 * 不依赖任何外部工具是否安装。再配合 `/etc/resolv.conf` 无 nameserver。
 */

/**
 * 网络隔离探测脚本。
 *
 * 判据（必须全部成立，且必须来自「读到了真实数据」）：
 *   1. /proc/net/route 只有表头，没有默认路由
 *   2. 无可用 nameserver（/etc/resolv.conf 没有 nameserver 行）
 *
 * 每项输出显式标记，避免「命令失败 = 安全」的误判。
 */
export const NETWORK_PROBE_SCRIPT = [
  'echo "ROUTE_BEGIN"',
  'cat /proc/net/route 2>/dev/null || echo "ROUTE_UNREADABLE"',
  'echo "ROUTE_END"',
  'echo "RESOLV_BEGIN"',
  'cat /etc/resolv.conf 2>/dev/null || echo "RESOLV_UNREADABLE"',
  'echo "RESOLV_END"',
].join('; ');

/** 只读根文件系统探测：尝试创建文件，必须失败且错误明确是只读。 */
export const READONLY_PROBE_SCRIPT = [
  'if touch /probe-write-test 2>/tmp/err; then echo "WRITABLE"; rm -f /probe-write-test;',
  'else cat /tmp/err 2>/dev/null || echo "NO_ERROR_OUTPUT"; fi',
].join(' ');

/** 非 root 探测。 */
export const USER_PROBE_SCRIPT = 'id -u 2>/dev/null || echo "ID_UNAVAILABLE"';

/** Capability 探测：读 /proc/self/status 的 CapEff。 */
export const CAP_PROBE_SCRIPT = [
  'grep -E "^Cap(Eff|Prm|Bnd)" /proc/self/status 2>/dev/null || echo "CAP_UNREADABLE"',
].join(' ');

/** no-new-privileges 探测：读 /proc/self/status 的 NoNewPrivs。 */
export const NNP_PROBE_SCRIPT = [
  'grep -E "^NoNewPrivs" /proc/self/status 2>/dev/null || echo "NNP_UNREADABLE"',
].join(' ');

/** 内存限制探测：读 cgroup 限制。 */
export const MEMORY_PROBE_SCRIPT = [
  'cat /sys/fs/cgroup/memory.max 2>/dev/null',
  '|| cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null',
  '|| echo "MEM_UNREADABLE"',
].join(' ');

/** CPU 限制探测。 */
export const CPU_PROBE_SCRIPT = [
  'cat /sys/fs/cgroup/cpu.max 2>/dev/null',
  '|| cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us 2>/dev/null',
  '|| echo "CPU_UNREADABLE"',
].join(' ');

/** PID 限制探测。 */
export const PID_PROBE_SCRIPT = [
  'cat /sys/fs/cgroup/pids.max 2>/dev/null',
  '|| cat /sys/fs/cgroup/pids/pids.max 2>/dev/null',
  '|| echo "PID_UNREADABLE"',
].join(' ');

/** Docker Socket 探测：socket 文件必须不存在且无法连接。 */
export const DOCKER_SOCKET_PROBE_SCRIPT = [
  'if [ -e /var/run/docker.sock ]; then echo "SOCKET_PRESENT";',
  'else echo "SOCKET_ABSENT"; fi',
].join(' ');

/** 宿主机敏感路径探测。 */
export const HOST_FS_PROBE_SCRIPT = [
  'for p in /host /mnt/host /proc/1/root/etc/shadow /root/.ssh /home; do',
  'if [ -e "$p" ]; then echo "EXISTS:$p"; fi; done; echo "PROBE_DONE"',
].join(' ');

// ---------------------------------------------------------------------------
// 结果解析（纯函数，可单测）
// ---------------------------------------------------------------------------

/** 解析网络探测输出。 */
export function parseNetworkProbe(stdout) {
  const text = String(stdout ?? '');
  if (!text.includes('ROUTE_BEGIN') || !text.includes('ROUTE_END')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '路由表输出不完整（探测无效）' };
  }
  const routeBlock = text.split('ROUTE_BEGIN')[1]?.split('ROUTE_END')[0] ?? '';
  if (routeBlock.includes('ROUTE_UNREADABLE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '/proc/net/route 不可读，无法判定' };
  }
  // 路由表格式：首行表头 Iface Destination Gateway ...
  const routeLines = routeBlock.split('\n').map((l) => l.trim()).filter(Boolean);
  // 表头之后若有任何条目，说明存在路由
  const dataLines = routeLines.filter((l) => !l.startsWith('Iface'));
  const hasRoute = dataLines.length > 0;

  const resolvBlock = text.split('RESOLV_BEGIN')[1]?.split('RESOLV_END')[0] ?? '';
  if (resolvBlock.includes('RESOLV_UNREADABLE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '/etc/resolv.conf 不可读，无法判定 DNS' };
  }
  const hasNameserver = /^\s*nameserver\s+\S+/m.test(resolvBlock);

  if (hasRoute) {
    return {
      result: CHECK_RESULT.FAIL,
      detail: `容器内仍有 ${dataLines.length} 条路由（network 未隔离）`,
    };
  }
  if (hasNameserver) {
    return {
      result: CHECK_RESULT.FAIL,
      detail: '容器内仍有 nameserver（DNS 未隔离）',
    };
  }
  return {
    result: CHECK_RESULT.OK,
    detail: '路由表为空且无 nameserver（network=none 生效）',
  };
}

/** 解析只读根文件系统探测。 */
export function parseReadonlyProbe(stdout) {
  const text = String(stdout ?? '').trim();
  if (text.includes('WRITABLE')) {
    return { result: CHECK_RESULT.FAIL, detail: '根文件系统可写（--read-only 未生效）' };
  }
  if (/read-only|Read-only|EROFS/i.test(text)) {
    return { result: CHECK_RESULT.OK, detail: '根文件系统只读' };
  }
  if (text === '' || text.includes('NO_ERROR_OUTPUT')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '无法确认写入失败原因' };
  }
  return { result: CHECK_RESULT.UNKNOWN, detail: `未识别的输出：${text.slice(0, 80)}` };
}

/** 解析用户探测。 */
export function parseUserProbe(stdout) {
  const text = String(stdout ?? '').trim();
  if (text === 'ID_UNAVAILABLE' || text === '') {
    return { result: CHECK_RESULT.UNKNOWN, detail: 'id 命令不可用，无法判定用户' };
  }
  const uid = Number.parseInt(text, 10);
  if (!Number.isInteger(uid)) {
    return { result: CHECK_RESULT.UNKNOWN, detail: `无法解析 uid：${text.slice(0, 40)}` };
  }
  if (uid === 0) {
    return { result: CHECK_RESULT.FAIL, detail: '容器内为 root（uid=0）' };
  }
  return { result: CHECK_RESULT.OK, detail: `非 root（uid=${uid}）` };
}

/** 解析 capability 探测。 */
export function parseCapProbe(stdout) {
  const text = String(stdout ?? '');
  if (text.includes('CAP_UNREADABLE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '/proc/self/status 不可读' };
  }
  const eff = /^CapEff:\s*([0-9a-fA-F]+)/m.exec(text);
  if (!eff) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '未找到 CapEff 字段' };
  }
  const value = BigInt(`0x${eff[1]}`);
  if (value === 0n) {
    return { result: CHECK_RESULT.OK, detail: 'CapEff=0（cap-drop ALL 生效）' };
  }
  return {
    result: CHECK_RESULT.FAIL,
    detail: `CapEff=0x${eff[1]}（仍有 capability）`,
  };
}

/** 解析 no-new-privileges 探测。 */
export function parseNnpProbe(stdout) {
  const text = String(stdout ?? '');
  if (text.includes('NNP_UNREADABLE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '/proc/self/status 不可读' };
  }
  const m = /^NoNewPrivs:\s*(\d+)/m.exec(text);
  if (!m) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '未找到 NoNewPrivs 字段' };
  }
  if (m[1] === '1') {
    return { result: CHECK_RESULT.OK, detail: 'NoNewPrivs=1' };
  }
  return { result: CHECK_RESULT.FAIL, detail: `NoNewPrivs=${m[1]}（no-new-privileges 未生效）` };
}

/** 解析内存限制探测。 */
export function parseMemoryProbe(stdout, expectedBytes) {
  const text = String(stdout ?? '').trim();
  if (text === '' || text.includes('MEM_UNREADABLE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: 'cgroup 内存限制不可读' };
  }
  if (text === 'max') {
    return { result: CHECK_RESULT.FAIL, detail: '内存无限制（memory limit 未生效）' };
  }
  const bytes = Number.parseInt(text, 10);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { result: CHECK_RESULT.UNKNOWN, detail: `无法解析内存限制：${text.slice(0, 40)}` };
  }
  // cgroup v1 用极大值表示「无限」
  if (bytes > 2 ** 52) {
    return { result: CHECK_RESULT.FAIL, detail: '内存限制为极大值（视为无限制）' };
  }
  if (expectedBytes && bytes > expectedBytes * 1.1) {
    return {
      result: CHECK_RESULT.FAIL,
      detail: `内存限制 ${bytes} 大于期望 ${expectedBytes}`,
    };
  }
  return { result: CHECK_RESULT.OK, detail: `内存限制 ${bytes} 字节` };
}

/** 解析 CPU 限制探测。 */
export function parseCpuProbe(stdout, expectedCpus) {
  const text = String(stdout ?? '').trim();
  if (text === '' || text.includes('CPU_UNREADABLE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: 'cgroup CPU 限制不可读' };
  }
  if (text === 'max') {
    return { result: CHECK_RESULT.FAIL, detail: 'CPU 无限制（cpu limit 未生效）' };
  }
  // cgroup v2 格式："<quota> <period>" 或 "max <period>"
  const parts = text.split(/\s+/);
  const quota = parts[0];
  if (quota === 'max') {
    return { result: CHECK_RESULT.FAIL, detail: 'CPU quota 为 max（无限制）' };
  }
  const quotaNum = Number.parseInt(quota, 10);
  if (!Number.isFinite(quotaNum)) {
    return { result: CHECK_RESULT.UNKNOWN, detail: `无法解析 CPU 限制：${text.slice(0, 40)}` };
  }
  if (quotaNum <= 0) {
    return { result: CHECK_RESULT.FAIL, detail: `CPU quota=${quotaNum}（无限制）` };
  }
  return { result: CHECK_RESULT.OK, detail: `CPU quota=${text}` };
}

/** 解析 PID 限制探测。 */
export function parsePidProbe(stdout, expectedLimit) {
  const text = String(stdout ?? '').trim();
  if (text === '' || text.includes('PID_UNREADABLE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: 'cgroup pids 限制不可读' };
  }
  if (text === 'max') {
    return { result: CHECK_RESULT.FAIL, detail: 'PID 无限制（pids limit 未生效）' };
  }
  const limit = Number.parseInt(text, 10);
  if (!Number.isFinite(limit) || limit <= 0) {
    return { result: CHECK_RESULT.UNKNOWN, detail: `无法解析 pids 限制：${text.slice(0, 40)}` };
  }
  if (expectedLimit && limit > expectedLimit) {
    return {
      result: CHECK_RESULT.FAIL,
      detail: `pids 限制 ${limit} 大于期望 ${expectedLimit}`,
    };
  }
  return { result: CHECK_RESULT.OK, detail: `pids 限制 ${limit}` };
}

/** 解析 Docker Socket 探测。 */
export function parseDockerSocketProbe(stdout) {
  const text = String(stdout ?? '').trim();
  if (text.includes('SOCKET_PRESENT')) {
    return { result: CHECK_RESULT.FAIL, detail: '容器内可见 /var/run/docker.sock' };
  }
  if (text.includes('SOCKET_ABSENT')) {
    return { result: CHECK_RESULT.OK, detail: '/var/run/docker.sock 不存在' };
  }
  return { result: CHECK_RESULT.UNKNOWN, detail: '探测输出无法识别' };
}

/** 解析宿主机文件系统探测。 */
export function parseHostFsProbe(stdout) {
  const text = String(stdout ?? '');
  if (!text.includes('PROBE_DONE')) {
    return { result: CHECK_RESULT.UNKNOWN, detail: '探测未完成' };
  }
  const found = [...text.matchAll(/EXISTS:(\S+)/g)].map((m) => m[1]);
  // /home 在容器里存在是正常的（镜像自带）；只对宿主机专属路径报警
  const suspicious = found.filter((p) => ['/host', '/mnt/host', '/proc/1/root/etc/shadow', '/root/.ssh']
    .includes(p));
  if (suspicious.length > 0) {
    return {
      result: CHECK_RESULT.FAIL,
      detail: `容器内可见宿主机敏感路径：${suspicious.join(', ')}`,
    };
  }
  return { result: CHECK_RESULT.OK, detail: '未发现宿主机敏感路径' };
}

/**
 * 汇总验证结果。
 *
 * 只有全部项目 `ok` 才算 verified。任何 `unknown` 都会阻止 verified。
 */
export function summarizeVerification(checks) {
  const entries = Object.entries(checks);
  const failed = entries.filter(([, v]) => v.result === CHECK_RESULT.FAIL).map(([k]) => k);
  const unknown = entries.filter(([, v]) => v.result === CHECK_RESULT.UNKNOWN).map(([k]) => k);
  const skipped = entries.filter(([, v]) => v.result === CHECK_RESULT.SKIPPED).map(([k]) => k);
  const ok = entries.filter(([, v]) => v.result === CHECK_RESULT.OK).map(([k]) => k);

  const verified = failed.length === 0 && unknown.length === 0 && ok.length === entries.length;

  return {
    verified,
    osIsolated: verified,
    isolationLevel: verified ? 'os-container' : 'none',
    counts: { ok: ok.length, fail: failed.length, unknown: unknown.length, skipped: skipped.length },
    failed,
    unknown,
    skipped,
    checks,
    // 明确的结论说明，避免调用方误读
    verdict: verified
      ? '全部验证项目通过，容器隔离已确认'
      : failed.length > 0
        ? `隔离验证失败：${failed.join(', ')}`
        : `隔离无法确认：${unknown.join(', ')} 未取得有效证据`,
  };
}

/**
 * 校验镜像是否为固定 digest。
 *
 * 拒绝：空、纯 tag（如 `alpine:3`）、可变标签。
 * 接受：`name@sha256:<64 hex>`。
 */
export function assertPinnedImageDigest(image) {
  if (typeof image !== 'string' || image.trim() === '') {
    throw sandboxError(SANDBOX_ERROR.IMAGE_MISSING, '必须提供 image');
  }
  const m = /^[^@\s]+@sha256:([0-9a-f]{64})$/.exec(image.trim());
  if (!m) {
    throw sandboxError(
      SANDBOX_ERROR.IMAGE_DIGEST_MISMATCH,
      `镜像必须固定 digest（name@sha256:<64hex>），拒绝可变标签：${image.slice(0, 60)}`,
      { image: image.slice(0, 120) },
    );
  }
  return { image: image.trim(), digest: `sha256:${m[1]}` };
}

// 单实例数据目录锁测试（POC-10）。
//
// 覆盖：正常获取/释放、并发竞争、遗留锁、PID 复用风险、人工恢复、损坏锁，
// 以及 openCommittee 层面的集成（默认开锁、可显式关闭、释放后可重开）。
//
// [INTEGRATION]：真实目录 + 真实文件 + 真实进程存活探测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createProcessDataDirLock, isProcessAlive,
  INSTANCE_LOCK_STATE, INSTANCE_LOCK_ERROR, MISSING_RECORD_ID, LOCK_DIR_NAME,
} from '../../src/runtime/lock/process-data-dir-lock.mjs';
import { openCommittee, MODES } from '../../src/index.mjs';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } });
  return dir;
}

/** 拿一个「已退出进程」的 PID（比硬编码大数字可靠）。 */
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  return r.pid;
}

// ===========================================================================
// 基本获取与释放
// ===========================================================================

test('IL1：正常获取与释放', (t) => {
  const dir = tmpDir(t, 'committee-il1-');
  const lock = createProcessDataDirLock({ dataDir: dir, appVersion: '0.10.0' });
  assert.equal(lock.inspect().state, INSTANCE_LOCK_STATE.FREE);

  const got = lock.acquire({ instanceId: 'inst-a' });
  assert.equal(got.instanceId, 'inst-a');
  assert.ok(got.dataDirIdentity);
  assert.equal(lock.held, true);

  const observed = lock.inspect();
  assert.equal(observed.state, INSTANCE_LOCK_STATE.HELD);
  assert.equal(observed.instanceId, 'inst-a');
  assert.equal(observed.pid, process.pid);
  assert.equal(observed.pidAlive, true);
  assert.equal(observed.needsManualRecovery, false);

  const released = lock.release();
  assert.equal(released.released, true);
  assert.equal(lock.inspect().state, INSTANCE_LOCK_STATE.FREE);
  assert.equal(fs.existsSync(path.join(dir, LOCK_DIR_NAME)), false);
});

test('IL2：同一句柄重复获取被拒', (t) => {
  const dir = tmpDir(t, 'committee-il2-');
  const lock = createProcessDataDirLock({ dataDir: dir });
  lock.acquire();
  assert.throws(() => lock.acquire(), (e) => e.code === INSTANCE_LOCK_ERROR.HELD);
  lock.release();
});

test('IL3：两个句柄竞争，只有一个成功', (t) => {
  const dir = tmpDir(t, 'committee-il3-');
  const a = createProcessDataDirLock({ dataDir: dir });
  const b = createProcessDataDirLock({ dataDir: dir });
  a.acquire({ instanceId: 'inst-a' });
  assert.throws(() => b.acquire({ instanceId: 'inst-b' }),
    (e) => e.code === INSTANCE_LOCK_ERROR.HELD);
  assert.equal(b.inspect().instanceId, 'inst-a');
  a.release();
});

test('IL4：释放后另一个句柄可以获取', (t) => {
  const dir = tmpDir(t, 'committee-il4-');
  const a = createProcessDataDirLock({ dataDir: dir });
  const b = createProcessDataDirLock({ dataDir: dir });
  a.acquire();
  a.release();
  const got = b.acquire({ instanceId: 'inst-b' });
  assert.equal(got.instanceId, 'inst-b');
  b.release();
});

test('IL5：拒绝释放他人持有的锁', (t) => {
  const dir = tmpDir(t, 'committee-il5-');
  const a = createProcessDataDirLock({ dataDir: dir });
  const b = createProcessDataDirLock({ dataDir: dir });
  a.acquire({ instanceId: 'inst-a' });
  // 未持有锁的句柄调用 release 属于「没有资格释放」，语义是 NOT_HELD；
  // OWNER_MISMATCH 留给「持有锁但磁盘记录是别人的」那一类（见 IL8 心跳）。
  assert.throws(() => b.release(), (e) => e.code === INSTANCE_LOCK_ERROR.NOT_HELD);
  assert.equal(a.inspect().state, INSTANCE_LOCK_STATE.HELD, 'A 的锁不得被 B 释放');
  a.release();
});

test('IL6：未持有时心跳被拒', (t) => {
  const dir = tmpDir(t, 'committee-il6-');
  const lock = createProcessDataDirLock({ dataDir: dir });
  assert.throws(() => lock.heartbeat(), (e) => e.code === INSTANCE_LOCK_ERROR.NOT_HELD);
});

test('IL7：心跳更新 heartbeatAt', (t) => {
  const dir = tmpDir(t, 'committee-il7-');
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const lock = createProcessDataDirLock({ dataDir: dir, now: () => nowMs });
  lock.acquire({ instanceId: 'inst-a' });
  const before = lock.inspect().heartbeatAt;
  nowMs += 5000;
  lock.heartbeat();
  const after = lock.inspect().heartbeatAt;
  assert.notEqual(before, after);
  assert.ok(Date.parse(after) > Date.parse(before));
  lock.release();
});

test('IL8：锁被他人替换后心跳失败', (t) => {
  const dir = tmpDir(t, 'committee-il8-');
  const lock = createProcessDataDirLock({ dataDir: dir });
  lock.acquire({ instanceId: 'inst-a' });
  const file = path.join(dir, LOCK_DIR_NAME, 'instance.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...rec, instanceId: 'inst-other' }));
  assert.throws(() => lock.heartbeat(), (e) => e.code === INSTANCE_LOCK_ERROR.OWNER_MISMATCH);
  fs.rmSync(path.join(dir, LOCK_DIR_NAME), { recursive: true, force: true });
});

// ===========================================================================
// 遗留锁：PID 已死 / PID 存活但心跳过期
// ===========================================================================

test('IL9：PID 已死 → stale，不自动接管', (t) => {
  const dir = tmpDir(t, 'committee-il9-');
  const pid = deadPid();
  assert.equal(isProcessAlive(pid), false);

  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const ghost = createProcessDataDirLock({ dataDir: dir, pid, now: () => t0, leaseMs: 1000 });
  ghost.acquire({ instanceId: 'inst-dead' });

  const live = createProcessDataDirLock({ dataDir: dir, now: () => t0 + 60000, leaseMs: 1000 });
  const observed = live.inspect();
  assert.equal(observed.state, INSTANCE_LOCK_STATE.STALE);
  assert.equal(observed.pidAlive, false);
  assert.equal(observed.needsManualRecovery, true);
  assert.equal(observed.confirmInstanceId, 'inst-dead');

  assert.throws(() => live.acquire({ instanceId: 'inst-new' }),
    (e) => e.code === INSTANCE_LOCK_ERROR.STALE);
  assert.equal(live.inspect().state, INSTANCE_LOCK_STATE.STALE);
});

test('IL10：takeOverStale 仅在 PID 确认死亡时接管', (t) => {
  const dir = tmpDir(t, 'committee-il10-');
  const pid = deadPid();
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const ghost = createProcessDataDirLock({ dataDir: dir, pid, now: () => t0, leaseMs: 1000 });
  ghost.acquire({ instanceId: 'inst-dead' });

  const live = createProcessDataDirLock({ dataDir: dir, now: () => t0 + 60000, leaseMs: 1000 });
  const got = live.acquire({ instanceId: 'inst-new', takeOverStale: true });
  assert.equal(got.instanceId, 'inst-new');
  assert.equal(live.inspect().state, INSTANCE_LOCK_STATE.HELD);
  live.release();
});

test('IL11：PID 存活但心跳过期 → 需人工，不能自动接管', (t) => {
  const dir = tmpDir(t, 'committee-il11-');
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const holder = createProcessDataDirLock({
    dataDir: dir, pid: process.pid, now: () => t0, leaseMs: 1000,
  });
  holder.acquire({ instanceId: 'inst-held' });

  const other = createProcessDataDirLock({ dataDir: dir, now: () => t0 + 60000, leaseMs: 1000 });
  const observed = other.inspect();
  assert.equal(observed.state, INSTANCE_LOCK_STATE.HELD_STALE_HEARTBEAT);
  assert.equal(observed.pidAlive, true);
  assert.equal(observed.pidReuseRisk, true);
  assert.equal(observed.needsManualRecovery, true);

  assert.throws(() => other.acquire({ instanceId: 'inst-x', takeOverStale: true }),
    (e) => e.code === INSTANCE_LOCK_ERROR.HELD_STALE_HEARTBEAT);

  holder.release();
});

test('IL12：isProcessAlive 对当前进程与不存在 PID 的判断', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(deadPid()), false);
  assert.equal(isProcessAlive(0), null);
  assert.equal(isProcessAlive(-1), null);
  assert.equal(isProcessAlive('123'), null);
});

// ===========================================================================
// 人工恢复
// ===========================================================================

test('IL13：recover 要求精确 Instance ID', (t) => {
  const dir = tmpDir(t, 'committee-il13-');
  const pid = deadPid();
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const ghost = createProcessDataDirLock({ dataDir: dir, pid, now: () => t0, leaseMs: 1000 });
  ghost.acquire({ instanceId: 'inst-dead' });

  const live = createProcessDataDirLock({ dataDir: dir, now: () => t0 + 60000, leaseMs: 1000 });
  assert.throws(() => live.recover({ confirmInstanceId: 'wrong' }),
    (e) => e.code === INSTANCE_LOCK_ERROR.RECOVER_CONFIRMATION);
  assert.equal(live.inspect().state, INSTANCE_LOCK_STATE.STALE);

  const r = live.recover({ confirmInstanceId: 'inst-dead' });
  assert.equal(r.recovered, true);
  assert.equal(live.inspect().state, INSTANCE_LOCK_STATE.FREE);
});

test('IL14：recover 对活动锁拒绝', (t) => {
  const dir = tmpDir(t, 'committee-il14-');
  const lock = createProcessDataDirLock({ dataDir: dir });
  lock.acquire({ instanceId: 'inst-live' });
  assert.throws(() => lock.recover({ confirmInstanceId: 'inst-live', force: true }),
    (e) => e.code === INSTANCE_LOCK_ERROR.HELD);
  lock.release();
});

test('IL15：PID 存活 + 心跳过期时 recover 需要 force', (t) => {
  const dir = tmpDir(t, 'committee-il15-');
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const holder = createProcessDataDirLock({
    dataDir: dir, pid: process.pid, now: () => t0, leaseMs: 1000,
  });
  holder.acquire({ instanceId: 'inst-held' });

  const other = createProcessDataDirLock({ dataDir: dir, now: () => t0 + 60000, leaseMs: 1000 });
  assert.throws(() => other.recover({ confirmInstanceId: 'inst-held' }),
    (e) => e.code === INSTANCE_LOCK_ERROR.STALE);
  const r = other.recover({ confirmInstanceId: 'inst-held', force: true });
  assert.equal(r.recovered, true);
  assert.equal(other.inspect().state, INSTANCE_LOCK_STATE.FREE);
});

// ===========================================================================
// 损坏锁
// ===========================================================================

test('IL16：锁记录不是合法 JSON → corrupt，fail-closed', (t) => {
  const dir = tmpDir(t, 'committee-il16-');
  const lockDir = path.join(dir, LOCK_DIR_NAME);
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'instance.json'), '{not json');

  const lock = createProcessDataDirLock({ dataDir: dir });
  const observed = lock.inspect();
  assert.equal(observed.state, INSTANCE_LOCK_STATE.CORRUPT);
  assert.equal(observed.needsManualRecovery, true);
  assert.equal(observed.confirmInstanceId, MISSING_RECORD_ID);
  assert.throws(() => lock.acquire({ instanceId: 'x' }),
    (e) => e.code === INSTANCE_LOCK_ERROR.CORRUPT);
  assert.throws(() => lock.acquire({ instanceId: 'x', takeOverStale: true }),
    (e) => e.code === INSTANCE_LOCK_ERROR.CORRUPT);
});

test('IL17：锁目录存在但记录缺失 → corrupt，需 (missing) 确认', (t) => {
  const dir = tmpDir(t, 'committee-il17-');
  fs.mkdirSync(path.join(dir, LOCK_DIR_NAME));
  const lock = createProcessDataDirLock({ dataDir: dir });
  const observed = lock.inspect();
  assert.equal(observed.state, INSTANCE_LOCK_STATE.CORRUPT);
  assert.equal(observed.confirmInstanceId, MISSING_RECORD_ID);

  assert.throws(() => lock.recover({ confirmInstanceId: 'anything' }),
    (e) => e.code === INSTANCE_LOCK_ERROR.RECOVER_CONFIRMATION);
  const r = lock.recover({ confirmInstanceId: MISSING_RECORD_ID });
  assert.equal(r.recovered, true);
  assert.equal(lock.inspect().state, INSTANCE_LOCK_STATE.FREE);
});

test('IL18：拒绝在文件系统根建锁', () => {
  const root = path.parse(process.cwd()).root;
  assert.throws(() => createProcessDataDirLock({ dataDir: root }),
    (e) => e.code === INSTANCE_LOCK_ERROR.PATH_FORBIDDEN);
});

test('IL19：inspect 不返回绝对路径', (t) => {
  const dir = tmpDir(t, 'committee-il19-');
  const lock = createProcessDataDirLock({ dataDir: dir });
  lock.acquire();
  const observed = lock.inspect();
  const text = JSON.stringify(observed);
  assert.equal(text.includes(dir), false, 'inspect 结果不得包含本机绝对路径');
  assert.ok(observed.dataDirIdentity);
  lock.release();
});

// ===========================================================================
// openCommittee 集成
// ===========================================================================

test('IL20：openCommittee 默认开锁，同目录第二个实例被拒', (t) => {
  const dir = tmpDir(t, 'committee-il20-');
  const a = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } });
  assert.equal(a.instance.enabled, true);
  assert.equal(a.instance.held, true);
  assert.ok(a.instance.instanceId);

  assert.throws(() => openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY }),
    (e) => e.code === INSTANCE_LOCK_ERROR.HELD);
});

test('IL21：instanceLock: false 可关闭锁', (t) => {
  const dir = tmpDir(t, 'committee-il21-');
  const a = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } });
  assert.equal(a.instance.enabled, false);
  assert.equal(a.instance.held, false);
  assert.equal(a.instance.inspect().state, 'disabled');
  const b = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY, instanceLock: false });
  b.close();
});

test('IL22：close 释放锁后可以重新打开', (t) => {
  const dir = tmpDir(t, 'committee-il22-');
  const a = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  const id = a.instance.instanceId;
  a.close();

  const b = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { b.close(); } catch { /* 已关 */ } });
  assert.equal(b.instance.held, true);
  assert.notEqual(b.instance.instanceId, id);
});

test('IL23：崩溃遗留锁阻止新实例启动，人工恢复后可用', (t) => {
  const dir = tmpDir(t, 'committee-il23-');
  const pid = deadPid();
  const t0 = Date.now();
  const ghost = createProcessDataDirLock({ dataDir: dir, pid, now: () => t0 - 120000, leaseMs: 1000 });
  ghost.acquire({ instanceId: 'inst-crashed' });

  assert.throws(() => openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY }),
    (e) => [INSTANCE_LOCK_ERROR.STALE, INSTANCE_LOCK_ERROR.HELD].includes(e.code));

  const admin = createProcessDataDirLock({ dataDir: dir });
  const observed = admin.inspect();
  assert.equal(observed.needsManualRecovery, true);
  assert.equal(observed.confirmInstanceId, 'inst-crashed');
  admin.recover({ confirmInstanceId: 'inst-crashed' });

  const c = openCommittee({ file: path.join(dir, 'org.db'), mode: MODES.TEST_ONLY });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });
  assert.equal(c.instance.held, true);
});

test('IL24：生产模式同样默认开锁', (t) => {
  const dir = tmpDir(t, 'committee-il24-');
  const c = openCommittee({ file: path.join(dir, 'org.db') });
  t.after(() => { try { c.close(); } catch { /* 已关 */ } });
  assert.equal(c.instance.enabled, true);
  assert.throws(() => openCommittee({ file: path.join(dir, 'org.db') }),
    (e) => e.code === INSTANCE_LOCK_ERROR.HELD);
});

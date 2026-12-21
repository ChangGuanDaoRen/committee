// 测试用临时目录注册表：保证即使断言失败也会清理，不留垃圾。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const registry = new Set();

export function makeTempDir(prefix = 'committee-poc01-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registry.add(dir);
  return dir;
}

/** 删除单个目录；失败时短暂重试（Windows 上刚关闭的 SQLite 句柄可能还没释放）。 */
export function removeDir(dir, { retries = 5 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      registry.delete(dir);
      return true;
    } catch {
      if (attempt === retries) return false;
      const wait = 20 * (attempt + 1);
      const until = Date.now() + wait;
      while (Date.now() < until) { /* 忙等，保持同步接口简单 */ }
    }
  }
  return false;
}

/** 数据库文件路径。 */
export function dbPath(dir, name = 'org.db') {
  return path.join(dir, name);
}

/** 一组典型的测试事件（POC-02 契约：payload 必填字段完整）。 */
export function sampleEvents() {
  return [
    {
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: 'p-1', displayName: '合成主体一', kind: 'agent' },
      actorRef: 'test:bootstrap',
      idempotencyKey: 'idem-p1',
    },
    {
      streamId: 'org',
      eventType: 'CommitteeCreated',
      payload: { committeeId: 'c-1', name: '合成中央委员会', parentCommitteeId: null },
      actorRef: 'test:bootstrap',
      idempotencyKey: 'idem-c1',
    },
    {
      streamId: 'org',
      eventType: 'MembershipGranted',
      payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1' },
      actorRef: 'test:bootstrap',
      idempotencyKey: 'idem-m1',
    },
  ];
}

/** POC-01 时代的旧格式事件（MembershipGranted 带 role），用于迁移/兼容测试。 */
export function legacySampleEvents() {
  return [
    {
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: 'p-1', displayName: '合成主体一', kind: 'agent' },
      actorRef: 'test:bootstrap',
      idempotencyKey: 'idem-p1',
      schemaVersion: 1,
    },
    {
      streamId: 'org',
      eventType: 'CommitteeCreated',
      payload: { committeeId: 'c-1', name: '合成中央委员会', parentCommitteeId: null },
      actorRef: 'test:bootstrap',
      idempotencyKey: 'idem-c1',
      schemaVersion: 1,
    },
    {
      streamId: 'org',
      eventType: 'MembershipGranted',
      payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1', role: 'member' },
      actorRef: 'test:bootstrap',
      idempotencyKey: 'idem-m1',
      schemaVersion: 1,
    },
  ];
}

// 进程退出兜底：任何未显式清理的目录都在这里删掉。
/**
 * 建临时目录并自动注册到测试清理（推荐用法）。
 * 与 makeTempDir 的区别：这个不需要再手写 t.after(removeDir)。
 */
export function makeTempDirFor(t, prefix = 'committee-tmp-') {
  const dir = makeTempDir(prefix);
  if (t?.after) t.after(() => removeDir(dir));
  return dir;
}

process.on('exit', () => {
  for (const dir of registry) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  registry.clear();
});

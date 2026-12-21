// 领域测试公共工具：每个用例独立临时库，结束清理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';
import { openOrgStore } from '../../src/persistence/org-store.mjs';
import { createOrganizationService } from '../../src/domain/organization-service.mjs';

const registry = new Set();

export function makeTempDir(prefix = 'committee-dom-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registry.add(dir);
  return dir;
}

export function removeDir(dir, { retries = 5 } = {}) {
  for (let i = 0; i <= retries; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      registry.delete(dir);
      return true;
    } catch {
      if (i === retries) return false;
      const until = Date.now() + 20 * (i + 1);
      while (Date.now() < until) { /* 等句柄释放 */ }
    }
  }
  return false;
}

/**
 * 建一个隔离组织实例，自动注册到清理列表。
 * 返回 { dir, file, store, org, close }。
 */
export function makeOrg(t, prefix = 'committee-dom-', options = {}) {
  const dir = makeTempDir(prefix);
  const file = path.join(dir, 'org.db');
  // rawAccess 供「制造损坏数据」类测试使用；正常测试不要打开
  const { rawAccess = false, ...rest } = options;
  const instance = rawAccess
    ? (() => {
      const store = openOrgStore({ file, ...rest, allowUnsafeRawAccess: true });
      return { store, org: createOrganizationService(store), close: () => store.close() };
    })()
    : (() => {
      // POC-04 起 __internal 只在显式 test_only 模式存在；测试必须显式声明。
      const c = openCommittee({ file, ...rest, mode: MODES.TEST_ONLY });
      return { store: c.__internal.store, org: c.__internal.org, committee: c, close: () => c.close() };
    })();
  const close = () => {
    try { instance.close(); } catch { /* 已关闭 */ }
  };
  if (t?.after) t.after(() => { close(); removeDir(dir); });
  return { dir, file, ...instance, close };
}

/** 确定性 ID 工厂：让测试断言可预测。 */
export function sequentialIdFactory(prefixSeed = 0) {
  const counters = new Map();
  let seed = prefixSeed;
  return (prefix) => {
    const n = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, n);
    seed += 1;
    return `${prefix}-t${String(n).padStart(3, '0')}`;
  };
}

/** 常用：注册一个合成主体。 */
export function reg(org, id, kind = 'agent', displayName = `主体${id}`) {
  return org.registerPrincipal({ principalId: id, kind, displayName, actorRef: 'test:setup' });
}

/** 常用：建委员会并返回 id。 */
export function mkCommittee(org, name, parentCommitteeId = null) {
  return org.createCommittee({ name, parentCommitteeId, actorRef: 'test:setup' }).payload.committeeId;
}

/** 常用：加入委员会并返回 membershipId。 */
export function join(org, principalId, committeeId) {
  return org.grantMembership({ principalId, committeeId, actorRef: 'test:setup' }).payload.membershipId;
}

/** 常用：定义职务并返回 roleDefinitionId。 */
export function defineRole(org, committeeId, name, scope = 'member') {
  return org.defineRole({ committeeId, name, scope, actorRef: 'test:setup' }).payload.roleDefinitionId;
}

/** 常用：任命并返回 roleAssignmentId。 */
export function assign(org, membershipId, roleDefinitionId, assignedBy = 'test:setup') {
  return org.assignRole({
    membershipId, roleDefinitionId, assignedBy, actorRef: 'test:setup',
  }).payload.roleAssignmentId;
}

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

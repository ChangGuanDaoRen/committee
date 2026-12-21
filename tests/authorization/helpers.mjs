// 授权测试公共工具（POC-03）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCommittee, MODES } from '../../src/index.mjs';

const registry = new Set();

export function makeTempDirFor(t, prefix = 'committee-auth-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registry.add(dir);
  if (t?.after) t.after(() => removeDir(dir));
  return dir;
}

export function removeDir(dir, { retries = 5 } = {}) {
  for (let i = 0; i <= retries; i += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true }); registry.delete(dir); return true; }
    catch { if (i === retries) return false; const until = Date.now() + 20 * (i + 1); while (Date.now() < until) { /* 等句柄 */ } }
  }
  return false;
}

/**
 * 建一个 test_only 的 Committee 实例，并完成合成起点。
 * 返回 { committee, seed, rootCtx, dir, close }。
 */
export async function makeSeeded(t, prefix = 'committee-auth-') {
  const dir = makeTempDirFor(t, prefix);
  const file = path.join(dir, 'org.db');
  const committee = openCommittee({ file, mode: MODES.TEST_ONLY });
  const seed = committee.bootstrap.seedSyntheticOrganization();
  const rootCtx = await committee.authenticator.authenticate({ principalId: seed.rootPrincipal });
  const close = () => { try { committee.close(); } catch { /* 已关闭 */ } };
  if (t?.after) t.after(close);
  return { committee, seed, rootCtx, dir, file, close };
}

/** 用 root 建一个 agent 主体并加入委员会，返回 { principalId, membershipId, ctx }。 */
export async function makeMember(t, { committee, seed, rootCtx }, { principalId, kind = 'agent' } = {}) {
  committee.commands.registerPrincipal(rootCtx, {
    principalId, kind, displayName: `主体 ${principalId}`,
  });
  const membershipId = committee.commands.grantMembership(rootCtx, {
    principalId, committeeId: seed.committeeId,
  }).payload.membershipId;
  const ctx = await committee.authenticator.authenticate({ principalId });
  return { principalId, membershipId, ctx };
}

/** 签一条只授权工具动作的 Mandate。 */
export function issueToolMandate(committee, { rootCtx, seed, granteePrincipalId, membershipId, actions, toolIds, constraints, delegable = false, maxDelegationDepth = 0, expiresInMs = 3600000 }) {
  const nowMs = Date.now();
  return committee.commands.issueMandate(rootCtx, {
    granteePrincipalId,
    committeeId: seed.committeeId,
    membershipId,
    actions,
    toolIds,
    // 默认不限制数据域：本 helper 用于验证动作/工具/资源 ID 边界，
    // 数据域边界由专门的用例声明后再测。授权声明了 dataDomains 时，
    // 请求必须显式带 dataDomains（fail-closed），所以默认留空。
    resourceScope: { resourceTypes: ['demo'], resourceIds: [], dataDomains: [] },
    constraints: constraints ?? {
      maxRisk: 'high', maxInvocationMs: 30000, maxOutputBytes: 1048576, networkAllowed: false,
    },
    validFrom: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + expiresInMs).toISOString(),
    delegable,
    maxDelegationDepth,
  });
}

process.on('exit', () => {
  for (const dir of registry) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  registry.clear();
});

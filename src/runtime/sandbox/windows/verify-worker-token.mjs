// Parent 独立 Native Helper 调用（POC-12.2）。
// 通过 Win32 API 按 PID 查询真实 Worker 进程的 Token/SID/Job 归属，
// 不使用 Launcher JSON 中的布尔字段。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function verifyWorkerTokenHelperPath() {
  return process.env.COMMITTEE_TOKEN_HELPER
    || path.join(path.dirname(process.env.COMMITTEE_SANDBOX_EVIDENCE
      || path.join(process.cwd(), 'temp', 'sandbox-evidence', 'sandbox-evidence.json')),
    'bin', 'verify-worker-token.exe');
}

export function queryWorkerToken({ pid, profileName = null, helperPath = verifyWorkerTokenHelperPath(), waitMs = 0, spawnImpl = spawnSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, errorCode: 'INVALID_PID' };
  if (!fs.existsSync(helperPath)) return { ok: false, errorCode: 'TOKEN_HELPER_MISSING' };
  const args = [];
  if (profileName) args.push('--profile', String(profileName));
  args.push(String(pid));
  if (waitMs > 0) args.push('--wait', String(waitMs));
  const r = spawnImpl(helperPath, args, {
    encoding: 'utf8', timeout: Math.max(5000, waitMs + 5000), windowsHide: true,
  });
  if (r.error) return { ok: false, errorCode: 'TOKEN_HELPER_FAILED', status: r.status, detail: String(r.error?.message ?? r.stderr ?? '').slice(0, 200) };
  try {
    const doc = JSON.parse(r.stdout);
    if (r.status !== 0) return { ok: false, errorCode: `TOKEN_HELPER_EXIT_${r.status}`, status: r.status, helperErrorCode: doc.errorCode, detail: JSON.stringify(doc).slice(0, 600) };
    if (doc.ok !== true || doc.pid !== pid) return { ok: false, errorCode: 'TOKEN_HELPER_BAD_RESULT' };
    return { ok: true, pid: doc.pid, tokenIsAppContainer: doc.tokenIsAppContainer === true,
      appContainerSid: String(doc.appContainerSid ?? ''), profileSid: String(doc.profileSid ?? ''),
      profileVerified: doc.profileVerified === true, sidMatchesProfile: doc.sidMatchesProfile === true,
      inJob: doc.inJob === true, exited: doc.exited === true,
      processCreatedAtMs: Number(doc.processCreatedAtMs) || 0 };
  } catch {
    return { ok: false, errorCode: 'TOKEN_HELPER_BAD_JSON' };
  }
}

/** Parent 独立核对 Launcher 证明中的 PID/SID/Job。 */
export function independentlyVerifyWorker({ proof, expectedSid = null, profileName = null, helperPath = verifyWorkerTokenHelperPath(), spawnImpl = spawnSync } = {}) {
  if (!proof || !Number.isInteger(Number(proof.pid))) return { verified: false, reason: 'MISSING_PID' };
  if (!profileName) profileName = process.env.COMMITTEE_APPCONTAINER_PROFILE ?? 'committee.poc11.sandbox';
  const q = queryWorkerToken({ pid: Number(proof.pid), profileName, helperPath, spawnImpl });
  if (!q.ok) return { verified: false, reason: `${q.errorCode}:helper=${q.helperErrorCode ?? ''}:${String(q.detail ?? '').slice(0, 300)}`, query: q };
  if (q.exited) return { verified: false, reason: 'WORKER_NOT_RUNNING', query: q };
  if (q.tokenIsAppContainer !== true) return { verified: false, reason: 'TOKEN_NOT_APPCONTAINER', query: q };
  if (!q.appContainerSid) return { verified: false, reason: 'TOKEN_SID_MISSING', query: q };
  if (!q.profileVerified) return { verified: false, reason: 'PROFILE_SID_UNAVAILABLE', query: q };
  if (!q.sidMatchesProfile) return { verified: false, reason: 'SID_MISMATCH', expected: q.profileSid, actual: q.appContainerSid, query: q };
  if (expectedSid && q.appContainerSid !== expectedSid) return { verified: false, reason: 'SID_MISMATCH', expected: expectedSid, actual: q.appContainerSid, query: q };
  if (q.inJob !== true) return { verified: false, reason: 'JOB_NOT_VERIFIED', query: q };
  if (proof.createdAt && q.processCreatedAtMs > 0) {
    const proofMs = Date.parse(proof.createdAt);
    if (Number.isFinite(proofMs) && Math.abs(q.processCreatedAtMs - proofMs) > 15000) {
      return { verified: false, reason: 'PID_CREATION_TIME_MISMATCH', query: q };
    }
  }
  return { verified: true, query: q, workerTokenVerified: true, jobMembershipVerified: true };
}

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

export function queryWorkerToken({ pid, helperPath = verifyWorkerTokenHelperPath(), waitMs = 0, spawnImpl = spawnSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, errorCode: 'INVALID_PID' };
  if (!fs.existsSync(helperPath)) return { ok: false, errorCode: 'TOKEN_HELPER_MISSING' };
  const r = spawnImpl(helperPath, waitMs > 0 ? [String(pid), '--wait', String(waitMs)] : [String(pid)], {
    encoding: 'utf8', timeout: Math.max(5000, waitMs + 5000), windowsHide: true,
  });
  if (r.error || r.status !== 0) return { ok: false, errorCode: 'TOKEN_HELPER_FAILED', status: r.status, detail: String(r.error?.message ?? r.stderr ?? r.stdout ?? '').slice(0, 200) };
  try {
    const doc = JSON.parse(r.stdout);
    if (doc.ok !== true || doc.pid !== pid) return { ok: false, errorCode: 'TOKEN_HELPER_BAD_RESULT' };
    return { ok: true, pid: doc.pid, tokenIsAppContainer: doc.tokenIsAppContainer === true,
      appContainerSid: String(doc.appContainerSid ?? ''), inJob: doc.inJob === true, exited: doc.exited === true };
  } catch {
    return { ok: false, errorCode: 'TOKEN_HELPER_BAD_JSON' };
  }
}

/** Parent 独立核对 Launcher 证明中的 PID/SID/Job。 */
export function independentlyVerifyWorker({ proof, expectedSid = null, helperPath = verifyWorkerTokenHelperPath(), spawnImpl = spawnSync } = {}) {
  if (!proof || !Number.isInteger(Number(proof.pid))) return { verified: false, reason: 'MISSING_PID' };
  if (expectedSid === null && process.env.COMMITTEE_EXPECTED_APPCONTAINER_SID) {
    expectedSid = process.env.COMMITTEE_EXPECTED_APPCONTAINER_SID;
  }
  const q = queryWorkerToken({ pid: Number(proof.pid), helperPath, spawnImpl });
  if (!q.ok) return { verified: false, reason: q.errorCode, query: q };
  if (q.exited) return { verified: false, reason: 'WORKER_NOT_RUNNING', query: q };
  if (q.tokenIsAppContainer !== true) return { verified: false, reason: 'TOKEN_NOT_APPCONTAINER', query: q };
  if (!q.appContainerSid) return { verified: false, reason: 'TOKEN_SID_MISSING', query: q };
  const expected = expectedSid;
  if (!expected || q.appContainerSid !== expected) return { verified: false, reason: 'SID_MISMATCH', expected, actual: q.appContainerSid, query: q };
  if (q.inJob !== true) return { verified: false, reason: 'JOB_NOT_VERIFIED', query: q };
  return { verified: true, query: q, workerTokenVerified: true, jobMembershipVerified: true };
}

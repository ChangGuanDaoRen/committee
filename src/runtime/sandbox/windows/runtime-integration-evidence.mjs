// Runtime 接入证据（POC-12.1）。
//
// POC-12 的普通 JSON/布尔值可被篡改且只有一份全局记录。本版：
//   - 每 Run 独立 evidence 文件（runtime-integration/<runId>.json），可查询历史；
//   - HMAC-SHA256 签名（宿主本地 key，文件 0600，不入库、不进日志）；
//   - 绑定 runId / launcher PID / worker PID / SID / Job 指纹 / nonce /
//     Execution Build Manifest / adapter / engine / provider registry / tool proxy。
// 旧的无签名证据一律视为 invalid/stale，不再当作 verified。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeSourceHash, sha256File } from './sandbox-evidence.mjs';
import { computeExecutionBuildManifest } from '../../evidence/execution-build-manifest.mjs';

export const RUNTIME_INTEGRATION_SCHEMA_VERSION = 2;

export function runtimeIntegrationPath() {
  return process.env.COMMITTEE_RUNTIME_EVIDENCE
    || path.join(path.dirname(defaultEvidencePathSafe()), 'runtime-integration.json');
}

function defaultEvidencePathSafe() {
  return process.env.COMMITTEE_SANDBOX_EVIDENCE
    || path.join(process.cwd(), 'temp', 'sandbox-evidence', 'sandbox-evidence.json');
}

export function runtimeEvidenceDir() {
  return process.env.COMMITTEE_RUNTIME_EVIDENCE_DIR
    || path.join(path.dirname(runtimeIntegrationPath()), 'runtime-integration');
}

function evidenceKeyPath() {
  return process.env.COMMITTEE_EVIDENCE_KEY_FILE
    || path.join(path.dirname(runtimeIntegrationPath()), 'runtime-evidence.key');
}

function ensureEvidenceKey() {
  const file = evidenceKeyPath();
  if (fs.existsSync(file)) return fs.readFileSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}

function signDoc(doc) {
  const hmac = crypto.createHmac('sha256', ensureEvidenceKey());
  hmac.update(JSON.stringify(doc));
  return hmac.digest('hex');
}

function verifyDoc(doc) {
  if (!doc || typeof doc !== 'object' || typeof doc.signature !== 'string') return false;
  const { signature, ...rest } = doc;
  try { return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(signDoc(rest), 'hex')); }
  catch { return false; }
}

export function recordRuntimeIntegration({
  runId, adapterId, providerId, launcherPath, launcherSha256,
  workerPid = null, launcherPid = null, appContainerSid = null, jobFingerprint = null,
  nonce = null, jobObject = null, networkMode = 'none', workspace = null,
  tokenVerified = false, jobVerified = false, workerTokenVerified = false,
  jobMembershipVerified = false, independentVerificationReason = null, now = () => Date.now(),
}) {
  const build = computeExecutionBuildManifest();
  const doc = {
    schemaVersion: RUNTIME_INTEGRATION_SCHEMA_VERSION,
    recordedAt: new Date(now()).toISOString(),
    runId, adapterId, adapterVersion: '1.1.0', providerId,
    launcherPath, launcherSha256, sourceHash: computeSourceHash(),
    buildManifestVersion: build.version, buildManifestHash: build.hash,
    workerPid, launcherPid, appContainerSid, jobFingerprint, nonce, jobObject,
    networkMode,
    workspaceIdentity: workspace ? crypto.createHash('sha256').update(String(workspace)).digest('hex') : null,
    workspacePresent: Boolean(workspace),
    tokenVerified, jobVerified,
    launcherTokenReported: tokenVerified === true,
    launcherJobReported: jobVerified === true,
    workerTokenVerified: workerTokenVerified === true,
    jobMembershipVerified: jobMembershipVerified === true,
    independentVerificationReason,
    independentVerification: workerTokenVerified === true && jobMembershipVerified === true,
    verificationLevel: workerTokenVerified === true && jobMembershipVerified === true ? 'parent-independent-win32' : 'launcher-reported',
    engineId: 'controlled-worker', engineVersion: '1.1.0',
    engineHash: build.files['src/runtime/adapters/controlled-worker/worker-entry.mjs'] ?? null,
    modelBrokerHash: build.files['src/runtime/model/model-broker.mjs'] ?? null,
    toolProxyHash: build.files['src/runtime/adapters/controlled-worker/controlled-worker-adapter.mjs'] ?? null,
    providerRegistryHash: build.files['src/runtime/model/provider-registry.mjs'] ?? null,
    protocolVersion: 1,
    evidenceKind: 'per_run_host_signed',
  };
  doc.signature = signDoc(doc);
  const dir = runtimeEvidenceDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${runId}.json`), `${JSON.stringify(doc, null, 2)}\n`);
  // 兼容旧调用方：全局 latest 也写一份（同样带签名）
  fs.mkdirSync(path.dirname(runtimeIntegrationPath()), { recursive: true });
  fs.writeFileSync(runtimeIntegrationPath(), `${JSON.stringify(doc, null, 2)}\n`);
  return doc;
}

export function loadRuntimeIntegration({
  platform = process.platform, file = null, runId = null, maxAgeHours = 24, now = () => Date.now(),
} = {}) {
  if (platform !== 'win32') return { status: 'not_applicable', reason: '非 Windows 平台', doc: null };
  const target = file ?? (runId ? path.join(runtimeEvidenceDir(), `${runId}.json`) : runtimeIntegrationPath());
  if (!fs.existsSync(target)) return { status: 'missing', reason: runId ? `Run ${runId} 没有独立证据` : '没有 Runtime 接入证据', doc: null };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(target, 'utf8')); } catch {
    return { status: 'invalid', reason: '证据不可解析', doc: null };
  }
  if (doc.schemaVersion !== RUNTIME_INTEGRATION_SCHEMA_VERSION) {
    return { status: 'invalid', reason: 'schemaVersion 不匹配（旧证据不得视为 verified）', doc: null };
  }
  if (!verifyDoc(doc)) return { status: 'invalid', reason: '证据 HMAC 不匹配（可能被篡改）', doc: null };
  if (runId && doc.runId !== runId) return { status: 'invalid', reason: '证据 runId 不匹配', doc: null };
  if (doc.sourceHash !== computeSourceHash()) return { status: 'stale', reason: '执行链源码已变更，Runtime 证据失效', doc: null };
  const build = computeExecutionBuildManifest();
  if (doc.buildManifestHash !== build.hash) return { status: 'stale', reason: 'Execution Build Manifest 已变更', doc: null };
  if (!doc.launcherPath || !fs.existsSync(doc.launcherPath) || sha256File(doc.launcherPath) !== doc.launcherSha256) {
    return { status: 'stale', reason: 'Launcher 不存在或 hash 不匹配', doc: null };
  }
  const at = Date.parse(doc.recordedAt ?? '');
  if (!Number.isFinite(at)) return { status: 'invalid', reason: 'recordedAt 非法', doc: null };
  if (now() - at > maxAgeHours * 3600000) return { status: 'stale', reason: `Runtime 证据超过 ${maxAgeHours} 小时`, doc: null };
  if (doc.networkMode !== 'none') return { status: 'invalid', reason: 'Runtime 证据记录的网络模式不是 none', doc: null };
  if (doc.tokenVerified !== true || doc.jobVerified !== true) return { status: 'invalid', reason: '缺少 Worker Token / Job Object 验证', doc: null };
  if (doc.workerTokenVerified === true && doc.jobMembershipVerified !== true) return { status: 'invalid', reason: '独立 Token 验证成立但 Job 归属未验证', doc: null };
  if (doc.jobMembershipVerified === true && doc.workerTokenVerified !== true) return { status: 'invalid', reason: '独立 Job 验证成立但 Token 未验证', doc: null };
  if (!doc.runId || !doc.workerPid || !doc.appContainerSid) return { status: 'invalid', reason: '证据缺少 PID/SID/runId 身份', doc: null };
  return { status: 'valid', reason: null, doc };
}

export function listRuntimeIntegrationEvidence({ runId = null } = {}) {
  const dir = runtimeEvidenceDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
    .filter((f) => !runId || f === `${runId}.json`)
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)));
}

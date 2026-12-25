#!/usr/bin/env node
// 跨进程 Run Store 竞争测试 Worker（真实独立 SQLite Connection）。
import { openRunStore } from '../../../src/runtime/run-store.mjs';

const [file, mode, rawPayload] = process.argv.slice(2);
const payload = JSON.parse(rawPayload);
const store = openRunStore({ file, busyTimeoutMs: 10000 });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

try {
  if (payload.startAt) {
    const delay = payload.startAt - Date.now();
    if (delay > 0) sleep(delay);
  }
  const { runId, requestId, fingerprint, adapterId = 'fake', maxConcurrentRuns = 1 } = payload;
  if (mode === 'request') {
    const result = store.appendEventsWithOutbox(
      [{
        runId, eventType: 'RunRequested', adapterId,
        payload: {
          principalId: 'p-a', membershipId: 'm-1', committeeId: 'c-1',
          mandateIds: ['md-1'], organizationRevision: 3, policyVersion: 'v1',
          adapterId, adapterVersion: '1.0.0', requestId, requestFingerprint: fingerprint,
          text: 'x',
        },
        idempotencyKey: `requested:${requestId}`,
      }],
      { commandId: `disp-${runId}`, runId, adapterId, payload: { runId }, state: 'pending', requestFingerprint: fingerprint },
      { admission: { maxConcurrentRuns } },
    );
    process.stdout.write(JSON.stringify({ ok: true, runId: result.replayRunId ?? runId, replay: Boolean(result.replayRunId) }));
  } else if (mode === 'reopen-replay') {
    const prior = store.getRunByRequestId(requestId);
    process.stdout.write(JSON.stringify({ ok: true, priorRunId: prior?.runId ?? null, fingerprint: prior?.requestFingerprint ?? null }));
  } else {
    process.stdout.write(JSON.stringify({ ok: false, error: 'unknown mode' }));
  }
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? 'UNKNOWN', message: String(error?.message ?? error) }));
} finally {
  try { store.close(); } catch { /* ignore */ }
}

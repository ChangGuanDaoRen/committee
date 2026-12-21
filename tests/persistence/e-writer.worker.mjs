// E 测试用的写线程：每个线程独立打开数据库，写一条事件后关闭。
import { parentPort, workerData } from 'node:worker_threads';
import { openOrgStore } from '../../src/persistence/org-store.mjs';

const { file, index, sharedIdempotencyKey = null, sameEventId = null } = workerData;

let store = null;
try {
  store = openOrgStore({ file, busyTimeoutMs: 15000 });
  const input = {
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: `p-w${index}`, displayName: `线程主体${index}`, kind: 'agent' },
    idempotencyKey: sharedIdempotencyKey ?? `idem-worker-${index}`,
  };
  if (sameEventId) input.eventId = sameEventId;
  const result = store.appendEvent(input);
  parentPort.postMessage({ ok: true, duplicate: result.duplicate, index });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    conflict: error.code === 'ORG_EVENT_ID_CONFLICT' || error.code === 'ORG_IDEMPOTENCY_CONFLICT',
    code: error.code ?? error.name,
    index,
  });
} finally {
  try { store?.close(); } catch { /* 已关闭 */ }
}

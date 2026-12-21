// E 测试用竞争写线程（POC-01.1 / 3.5）。
//
// 流程：
// 1. 打开数据库，读到当前版本（所有 worker 都读到同一个值）。
// 2. 通过 SharedArrayBuffer 屏障 + Atomics 等待，确保所有 worker 同时进入提交阶段。
// 3. 每个 worker 用相同 expectedRevision、不同 eventId 提交。
// 4. 恰好一个成功，其余得到 ORG_REVISION_CONFLICT。
import { parentPort, workerData } from 'node:worker_threads';
import { openOrgStore } from '../../src/persistence/org-store.mjs';

const {
  file,
  index,
  barrierBuffer,
  totalWorkers,
  expectedRevision,
} = workerData;

const barrier = new Int32Array(barrierBuffer);

let store = null;
try {
  store = openOrgStore({ file, busyTimeoutMs: 20000 });

  // 阶段 1：确认自己读到的版本与协调者一致（证明大家起点相同）
  const observedRevision = store.currentRevision('org');
  if (observedRevision !== expectedRevision) {
    parentPort.postMessage({
      ok: false,
      phase: 'precheck',
      code: 'PRECHECK_REVISION_MISMATCH',
      observedRevision,
      expectedRevision,
      index,
    });
    process.exit(0);
  }

  // 阶段 2：到达屏障后等待，直到协调者放行
  const arrived = Atomics.add(barrier, 0, 1) + 1;
  if (arrived === totalWorkers) {
    // 最后一个到达的负责放行
    Atomics.store(barrier, 1, 1);
    Atomics.notify(barrier, 1);
  } else {
    // 其余等待放行信号
    while (Atomics.load(barrier, 1) === 0) {
      Atomics.wait(barrier, 1, 0, 30000);
    }
  }

  // 阶段 3：同时提交
  const result = store.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: `p-race-${index}`, displayName: `竞争主体${index}`, kind: 'agent' },
    actorRef: `test:race-${index}`,
    eventId: `evt-race-${index}`,
    expectedRevision,
  });

  parentPort.postMessage({
    ok: true,
    duplicate: result.duplicate,
    revision: result.event.streamRevision,
    eventId: result.event.eventId,
    index,
  });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    phase: 'commit',
    code: error.code ?? error.name,
    index,
  });
} finally {
  try { store?.close(); } catch { /* 已关闭 */ }
}

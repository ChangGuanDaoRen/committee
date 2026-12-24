import test from 'node:test';
import assert from 'node:assert/strict';
import { RunExecutionControl } from '../../src/runtime/execution/run-execution-control.mjs';

test('EC1：Run 级 AbortSignal 不影响其他 Run', () => {
  const a = new RunExecutionControl({ runId: 'a' });
  const b = new RunExecutionControl({ runId: 'b' });
  a.requestCancel('test');
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted, false);
});

test('EC2：活跃请求可追踪并在取消后快照中可见', () => {
  const c = new RunExecutionControl({ runId: 'r' });
  const done = c.trackModel('m1');
  c.trackTool('t1');
  c.requestCancel('test');
  assert.deepEqual(c.snapshot().activeModelRequests, ['m1']);
  done();
  assert.deepEqual(c.snapshot().activeModelRequests, []);
});

test('EC3：Deadline 到期拒绝新请求', () => {
  let clock = 0;
  const c = new RunExecutionControl({ runId: 'r', deadlineAt: 10, now: () => clock });
  clock = 11;
  assert.throws(() => c.assertNotExpired(), /Deadline/);
});

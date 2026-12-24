import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnBridgeWorker } from '../../src/runtime/bridge/bridge-client.mjs';

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = { write() {}, end() {}, destroyed: false, writableEnded: false, on() {} };
  child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
  return child;
}

test('BF1：已 abort 的 signal 立即 reject，不留 waiter', async () => {
  const child = fakeChild();
  const controller = new AbortController(); controller.abort();
  const bridge = spawnBridgeWorker({ existingChild: child });
  await assert.rejects(() => bridge.waitFor('run.completed', 1000, { signal: controller.signal }), /已取消/);
  assert.equal(bridge.pendingWaiterCount, 0);
  child.emit('exit', 0);
});

test('BF2：waitForTerminal 外部 abort 清理所有 waiter', async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const bridge = spawnBridgeWorker({ existingChild: child });
  const p = bridge.waitForTerminal(10000, { signal: controller.signal }).catch((e) => e.code);
  setTimeout(() => controller.abort(), 30);
  assert.equal(await p, 'RUNTIME_OUTCOME_UNKNOWN');
  assert.equal(bridge.pendingWaiterCount, 0);
  child.emit('exit', 0);
});

test('BF3：malformed JSON / duplicate messageId / unknown type / runId 不匹配均触发 fail-closed', () => {
  const violations = [];
  const child = fakeChild();
  const bridge = spawnBridgeWorker({ existingChild: child, expectedRunId: 'run-1',
    onProtocolViolation: (v) => violations.push(v.code) });
  child.stdout.emit('data', 'not-json\n');
  child.stdout.emit('data', JSON.stringify({ protocolVersion: 1, messageId: 'm1', runId: 'run-1', type: 'bridge.ready', payload: {} }) + '\n');
  child.stdout.emit('data', JSON.stringify({ protocolVersion: 1, messageId: 'm1', runId: 'run-1', type: 'bridge.ready', payload: {} }) + '\n');
  child.stdout.emit('data', JSON.stringify({ protocolVersion: 1, messageId: 'm2', runId: 'run-1', type: 'weird.type', payload: {} }) + '\n');
  child.stdout.emit('data', JSON.stringify({ protocolVersion: 1, messageId: 'm3', runId: 'run-2', type: 'run.event', payload: {} }) + '\n');
  assert.ok(violations.includes('BRIDGE_MALFORMED_MESSAGE'), violations.join(','));
  assert.ok(violations.includes('DUPLICATE_MESSAGE_ID'), violations.join(','));
  assert.ok(violations.includes('BRIDGE_UNKNOWN_MESSAGE_TYPE'), violations.join(','));
  assert.ok(violations.includes('RUN_ID_MISMATCH'), violations.join(','));
  child.emit('exit', 0);
});

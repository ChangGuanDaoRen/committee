// 测试 I：幂等请求语义（POC-01.1 / 3.2）。
//
// 请求指纹 = streamId + eventType + payload + actorRef。
// 时间戳不参与：occurredAt 由调用方给（重试时常重算），recordedAt 系统生成。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openOrgStore, requestFingerprint } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath } from './helpers.mjs';

const base = {
  streamId: 'org',
  eventType: 'PrincipalRegistered',
  payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' },
  actorRef: 'actor:A',
};

function store(t, prefix) {
  const dir = makeTempDir(prefix);
  const s = openOrgStore({ file: dbPath(dir) });
  t.after(() => { s.close(); removeDir(dir); });
  return s;
}

test('I1：同 eventId 同语义 → 幂等成功', (t) => {
  const s = store(t, 'committee-i1-');
  s.appendEvent({ ...base, eventId: 'e1' });
  const r = s.appendEvent({ ...base, eventId: 'e1' });
  assert.equal(r.duplicate, true);
  assert.equal(s.readEvents().length, 1);
});

test('I2：同 eventId 但 actorRef 不同 → 冲突（不同主体做的不是同一件事）', (t) => {
  const s = store(t, 'committee-i2-');
  s.appendEvent({ ...base, eventId: 'e2' });
  assert.throws(
    () => s.appendEvent({ ...base, eventId: 'e2', actorRef: 'actor:B' }),
    (e) => e.code === 'ORG_EVENT_ID_CONFLICT',
  );
  assert.equal(s.readEvents().length, 1);
});

test('I3：同 eventId 但 eventType 不同 → 冲突', (t) => {
  const s = store(t, 'committee-i3-');
  s.appendEvent({ ...base, eventId: 'e3' });
  assert.throws(
    () => s.appendEvent({ ...base, eventId: 'e3', eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '合成委员会', parentCommitteeId: null } }),
    (e) => e.code === 'ORG_EVENT_ID_CONFLICT',
  );
});

test('I4：同 eventId 但 payload 不同 → 冲突', (t) => {
  const s = store(t, 'committee-i4-');
  s.appendEvent({ ...base, eventId: 'e4' });
  assert.throws(
    () => s.appendEvent({ ...base, eventId: 'e4', payload: { principalId: 'p-1', displayName: '改过', kind: 'agent' } }),
    (e) => e.code === 'ORG_EVENT_ID_CONFLICT',
  );
});

test('I5：occurredAt 不同不影响幂等（重试时重算时间不应变成冲突）', (t) => {
  const s = store(t, 'committee-i5-');
  s.appendEvent({ ...base, eventId: 'e5', occurredAt: '2026-01-01T00:00:00.000Z' });
  const r = s.appendEvent({ ...base, eventId: 'e5', occurredAt: '2026-06-01T12:00:00.000Z' });
  assert.equal(r.duplicate, true);
  assert.equal(s.readEvents()[0].occurredAt, '2026-01-01T00:00:00.000Z', '保留首次写入的 occurredAt');
  assert.equal(s.readEvents().length, 1);
});

test('I6：同幂等键同语义 → 幂等成功；不同语义 → 冲突', (t) => {
  const s = store(t, 'committee-i6-');
  const first = s.appendEvent({ ...base, idempotencyKey: 'k1' });
  const again = s.appendEvent({ ...base, idempotencyKey: 'k1' });
  assert.equal(again.duplicate, true);
  assert.equal(again.event.eventId, first.event.eventId);

  assert.throws(
    () => s.appendEvent({ ...base, idempotencyKey: 'k1', actorRef: 'actor:B' }),
    (e) => e.code === 'ORG_IDEMPOTENCY_CONFLICT',
  );
  assert.equal(s.readEvents().length, 1);
});

test('I7：同幂等键但 payload 不同 → 冲突', (t) => {
  const s = store(t, 'committee-i7-');
  s.appendEvent({ ...base, idempotencyKey: 'k2' });
  assert.throws(
    () => s.appendEvent({ ...base, idempotencyKey: 'k2', payload: { principalId: 'p-9', displayName: '另一个', kind: 'agent' } }),
    (e) => e.code === 'ORG_IDEMPOTENCY_CONFLICT',
  );
});

test('I8：不同 streamId 不会被当作同一事件（且当前单流约束先拦住）', (t) => {
  const s = store(t, 'committee-i8-');
  s.appendEvent({ ...base, eventId: 'e8' });
  // 单流约束优先：非 org 流直接拒绝，不会误判成 duplicate
  assert.throws(
    () => s.appendEvent({ ...base, eventId: 'e8', streamId: 'other' }),
    (e) => e.code === 'ORG_UNKNOWN_STREAM',
  );
});

test('I9：请求指纹覆盖四个语义字段，且与时间无关', () => {
  const a = requestFingerprint(base);
  const b = requestFingerprint({ ...base, occurredAt: '2030-01-01T00:00:00Z' });
  assert.equal(a, b, 'occurredAt 不应进入指纹');

  assert.notEqual(a, requestFingerprint({ ...base, actorRef: 'actor:B' }), 'actorRef 必须进入指纹');
  assert.notEqual(a, requestFingerprint({ ...base, eventType: 'CommitteeCreated' }), 'eventType 必须进入指纹');
  assert.notEqual(a, requestFingerprint({ ...base, streamId: 'other' }), 'streamId 必须进入指纹');
  assert.notEqual(a, requestFingerprint({ ...base, payload: { principalId: 'p-2', displayName: '主体一', kind: 'agent' } }), 'payload 必须进入指纹');
});

test('I10：payload 键顺序不影响指纹', (t) => {
  const s = store(t, 'committee-i10-');
  s.appendEvent({ ...base, eventId: 'e10', payload: { principalId: 'p-1', displayName: '主体一', kind: 'agent' } });
  const r = s.appendEvent({ ...base, eventId: 'e10', payload: { kind: 'agent', principalId: 'p-1', displayName: '主体一' } });
  assert.equal(r.duplicate, true);
});

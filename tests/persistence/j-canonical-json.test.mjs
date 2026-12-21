// 测试 J：JSON 规范化边界（POC-01.1 / 3.3）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, CanonicalJsonError, openOrgStore } from '../../src/persistence/org-store.mjs';
import { makeTempDir, removeDir, dbPath } from './helpers.mjs';

test('J1：[undefined] 与 [null] 不得碰撞', () => {
  assert.throws(
    () => canonicalJson([undefined]),
    (e) => e instanceof CanonicalJsonError && e.code === 'JSON_UNDEFINED_VALUE',
  );
  assert.equal(canonicalJson([null]), '[null]');
  // 两者语义不同，序列化结果必须不同（这里是一个拒绝、一个产出）
  assert.notEqual(canonicalJson([]), canonicalJson([null]));
});

test('J2：稀疏数组被拒绝', () => {
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => canonicalJson([1, , 3]), (e) => e.code === 'JSON_ARRAY_HOLE');
});

test('J3：对象里值为 undefined 的键被丢弃（与 JSON.stringify 一致）', () => {
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(canonicalJson({ a: 1 }), '{"a":1}');
});

test('J4：function / symbol / bigint 被拒绝', () => {
  assert.throws(() => canonicalJson({ a: () => 1 }), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  assert.throws(() => canonicalJson({ a: Symbol('x') }), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  assert.throws(() => canonicalJson({ a: 1n }), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  assert.throws(() => canonicalJson(() => 1), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  assert.throws(() => canonicalJson(Symbol('x')), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  assert.throws(() => canonicalJson(1n), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
});

test('J5：循环引用被拒绝且报错信息带位置', () => {
  const a = { name: 'a' };
  a.self = a;
  assert.throws(
    () => canonicalJson(a),
    (e) => e.code === 'JSON_CIRCULAR_REFERENCE' && typeof e.at === 'string',
  );
  const arr = [];
  arr.push(arr);
  assert.throws(() => canonicalJson(arr), (e) => e.code === 'JSON_CIRCULAR_REFERENCE');
  // 同一对象出现两次但不是循环，应当允许
  const shared = { x: 1 };
  assert.equal(canonicalJson({ a: shared, b: shared }), '{"a":{"x":1},"b":{"x":1}}');
});

test('J6：NaN / Infinity 被拒绝', () => {
  assert.throws(() => canonicalJson({ a: NaN }), (e) => e.code === 'JSON_NON_FINITE_NUMBER');
  assert.throws(() => canonicalJson({ a: Infinity }), (e) => e.code === 'JSON_NON_FINITE_NUMBER');
  assert.throws(() => canonicalJson({ a: -Infinity }), (e) => e.code === 'JSON_NON_FINITE_NUMBER');
});

test('J7：非普通对象（Date / Map / Set / 类实例）被拒绝', () => {
  assert.throws(() => canonicalJson({ d: new Date() }), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  assert.throws(() => canonicalJson({ m: new Map() }), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  assert.throws(() => canonicalJson({ s: new Set() }), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
  class Foo { constructor() { this.x = 1; } }
  assert.throws(() => canonicalJson({ f: new Foo() }), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
});

test('J8：Object.create(null) 被接受（无原型普通对象）', () => {
  const obj = Object.create(null);
  obj.b = 2;
  obj.a = 1;
  assert.equal(canonicalJson(obj), '{"a":1,"b":2}');
});

test('J9：可枚举 symbol 键被拒绝', () => {
  const obj = { a: 1 };
  obj[Symbol('s')] = 2;
  assert.throws(() => canonicalJson(obj), (e) => e.code === 'JSON_UNSUPPORTED_TYPE');
});

test('J10：允许的 JSON 数据序列化稳定且可往返', () => {
  const samples = [
    null, true, false, 0, -0, 1, -1, 1.5, '', 'x', '中文',
    [], [1, 2, 3], [[1], [2, [3]]],
    {}, { a: 1 }, { b: 2, a: 1 }, { a: { b: { c: [1, { d: null }] } } },
  ];
  for (const value of samples) {
    const once = canonicalJson(value);
    const twice = canonicalJson(value);
    assert.equal(once, twice, `序列化不稳定：${once}`);
    // 能被 JSON.parse 接受，且再序列化结果一致
    assert.equal(canonicalJson(JSON.parse(once)), once, `往返不一致：${once}`);
  }
});

test('J11：键排序保证同一语义同一结果', () => {
  assert.equal(canonicalJson({ z: 1, a: 2, m: 3 }), canonicalJson({ a: 2, m: 3, z: 1 }));
  assert.equal(canonicalJson({ z: 1, a: 2, m: 3 }), '{"a":2,"m":3,"z":1}');
});

test('J12：非法 payload 在 appendEvent 被拒绝，且不落库', (t) => {
  const dir = makeTempDir('committee-j12-');
  const s = openOrgStore({ file: dbPath(dir) });
  t.after(() => { s.close(); removeDir(dir); });

  assert.throws(
    () => s.appendEvent({
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: 'p-1', bad: () => 1 },
    }),
    (e) => e.code === 'ORG_INVALID_PAYLOAD',
  );
  assert.equal(s.readEvents().length, 0);
  assert.equal(s.currentRevision(), 0);
});

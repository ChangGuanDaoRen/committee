// JSON 规范化（POC-01.1 加固）。
//
// 为什么单独成文件：规范化结果是幂等指纹与 payload 哈希的基础，
// 它必须对「什么算合法 JSON」有明确、可测试的答案，而不是靠 JSON.stringify 的默认行为。
//
// 规则（严格 JSON 子集，超出即拒绝）：
// - 只允许 null / boolean / finite number / string / array / plain object。
// - 对象键按字典序排序，保证同一语义得到同一字符串。
// - 对象里值为 undefined 的键直接丢弃（与 JSON.stringify 一致，且语义上「没有这个字段」）。
// - 数组里的 undefined 一律拒绝：若静默转成 null，[undefined] 与 [null] 会碰撞，
//   两者语义不同（一个是「没有值」，一个是「值就是 null」）。
// - 拒绝：function / symbol / bigint / Date / Map / Set / 类实例 / 稀疏数组 /
//   循环引用 / NaN / Infinity / 非有限数。
// - 拒绝原型不是 Object.prototype 或 null 的对象（避免把类实例当数据）。

export class CanonicalJsonError extends Error {
  constructor(code, message, at = '$') {
    super(`${code}: ${message}（位置 ${at}）`);
    this.name = 'CanonicalJsonError';
    this.code = code;
    this.at = at;
  }
}

function describe(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type !== 'object') return type;
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) return 'array';
  if (proto === null) return 'object(null-prototype)';
  const name = proto?.constructor?.name;
  return name ? `object(${name})` : 'object';
}

/**
 * 把值序列化为规范 JSON 字符串。
 * @param {unknown} value
 * @returns {string}
 * @throws {CanonicalJsonError}
 */
export function canonicalJson(value) {
  return encode(value, '$', new Set());
}

function encode(value, at, seen) {
  if (value === null) return 'null';

  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new CanonicalJsonError('JSON_NON_FINITE_NUMBER', `${String(value)} 不是有限数字`, at);
    }
    return JSON.stringify(value);
  }
  if (type === 'undefined') {
    throw new CanonicalJsonError('JSON_UNDEFINED_VALUE', '不允许 undefined', at);
  }
  if (type === 'function') {
    throw new CanonicalJsonError('JSON_UNSUPPORTED_TYPE', '不允许 function', at);
  }
  if (type === 'symbol') {
    throw new CanonicalJsonError('JSON_UNSUPPORTED_TYPE', '不允许 symbol', at);
  }
  if (type === 'bigint') {
    throw new CanonicalJsonError('JSON_UNSUPPORTED_TYPE', '不允许 bigint', at);
  }
  if (type !== 'object') {
    throw new CanonicalJsonError('JSON_UNSUPPORTED_TYPE', `不支持的类型 ${type}`, at);
  }

  if (seen.has(value)) {
    throw new CanonicalJsonError('JSON_CIRCULAR_REFERENCE', '存在循环引用', at);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) return encodeArray(value, at, seen);
    return encodeObject(value, at, seen);
  } finally {
    seen.delete(value);
  }
}

function encodeArray(array, at, seen) {
  const parts = [];
  for (let i = 0; i < array.length; i += 1) {
    // 稀疏数组的空洞与显式 undefined 同样拒绝：两者都表示「没有值」，
    // 静默转 null 会与真正的 null 碰撞。
    if (!Object.hasOwn(array, i)) {
      throw new CanonicalJsonError('JSON_ARRAY_HOLE', '数组存在空洞', `${at}[${i}]`);
    }
    parts.push(encode(array[i], `${at}[${i}]`, seen));
  }
  return `[${parts.join(',')}]`;
}

function encodeObject(object, at, seen) {
  const proto = Object.getPrototypeOf(object);
  if (proto !== Object.prototype && proto !== null) {
    throw new CanonicalJsonError(
      'JSON_UNSUPPORTED_TYPE',
      `只接受普通对象，收到 ${describe(object)}`,
      at,
    );
  }
  // 只取自有可枚举字符串键；symbol 键本身不可表示，直接拒绝以免静默丢失语义。
  const symbols = Object.getOwnPropertySymbols(object)
    .filter((sym) => Object.getOwnPropertyDescriptor(object, sym).enumerable);
  if (symbols.length > 0) {
    throw new CanonicalJsonError('JSON_UNSUPPORTED_TYPE', '对象含可枚举 symbol 键', at);
  }

  const keys = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort();

  const parts = keys.map((key) => {
    const child = object[key];
    return `${JSON.stringify(key)}:${encode(child, `${at}.${key}`, seen)}`;
  });
  return `{${parts.join(',')}}`;
}

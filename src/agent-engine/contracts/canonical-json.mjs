// Agent Engine 内置规范化 JSON（不依赖 src/persistence，确保 Worker Workspace 自包含）。
export class CanonicalJsonError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'CanonicalJsonError';
    this.code = code;
  }
}

export function canonicalJson(value) {
  return encode(value, new Set());
}

function encode(value, seen) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new CanonicalJsonError('JSON_NON_FINITE_NUMBER', String(value));
    return JSON.stringify(value);
  }
  if (type !== 'object') throw new CanonicalJsonError('JSON_UNSUPPORTED_TYPE', `不支持的类型 ${type}`);
  if (seen.has(value)) throw new CanonicalJsonError('JSON_CIRCULAR_REFERENCE', '循环引用');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => {
        if (item === undefined) throw new CanonicalJsonError('JSON_UNDEFINED_VALUE', '数组不允许 undefined');
        return encode(item, seen);
      }).join(',')}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalJsonError('JSON_UNSUPPORTED_TYPE', '只接受普通对象');
    }
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(value[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

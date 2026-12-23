// 调度包装层：把 Obsidian CLI Adapter 的调用交给调度器（POC-11）。
//
// 为什么用包装层而不是改 Adapter 内部：
// Adapter 的职责是「把操作翻译成确定性 CLI 命令并校验」；
// 调度/缓存/合并是另一层关注点。包装层不改变 Adapter 的任何校验行为，
// 只决定「什么时候真正起进程、能不能复用最近的结果」。
//
// 缓存策略（有意保守）：
//   - 缓存：列表、标签、属性结构、搜索、链接、大纲、文件信息（短 TTL）
//   - **不缓存** readDocument：读取内容要用于 CAS 比较，宁可多起一次进程，
//     也不能拿旧内容去比较（Obsidian 与 Sync 随时可能改文件）
//   - 写入：串行 + 写后失效该 Vault 缓存

import { createObsidianRequestScheduler } from './obsidian-request-scheduler.mjs';

/** 可缓存的只读操作。 */
const CACHEABLE = new Set([
  'listFiles', 'listTags', 'listProperties', 'search', 'backlinks',
  'outgoingLinks', 'unresolvedLinks', 'orphanDocuments', 'deadendDocuments',
  'outline', 'fileInfo', 'wordCount', 'vaultInfo', 'listVaults',
]);

/** 写入操作（串行 + 失效缓存）。 */
const WRITES = new Set([
  'createDocument', 'appendDocument', 'prependDocument', 'replaceDocumentContent',
]);

/**
 * 包装 Adapter，使每次调用经过调度器。
 *
 * @param {object} adapter
 * @param {object} [scheduler]
 */
export function createScheduledAdapter(adapter, scheduler = createObsidianRequestScheduler()) {
  const wrapped = {};

  function vaultOf(args) {
    return args?.vault ?? args?.vaultName ?? '__global__';
  }

  for (const [name, fn] of Object.entries(adapter)) {
    if (typeof fn !== 'function') {
      wrapped[name] = fn;
      continue;
    }
    if (name === 'createDocument' || WRITES.has(name)) {
      wrapped[name] = (args) => scheduler.runWrite({
        vault: vaultOf(args), command: name, fn: () => fn.call(adapter, args),
      });
      continue;
    }
    if (name === 'readDocument' || name === 'documentExists' || name === 'getStatus' || name === 'assertReady') {
      // 不缓存（CAS / 状态探测必须实时）
      wrapped[name] = (args) => scheduler.runRead({
        vault: vaultOf(args), command: name, args: args ?? {}, useCache: false,
        fn: () => fn.call(adapter, args),
      });
      continue;
    }
    if (CACHEABLE.has(name)) {
      wrapped[name] = (args) => scheduler.runRead({
        vault: vaultOf(args), command: name, args: args ?? {},
        fn: () => fn.call(adapter, args),
      });
      continue;
    }
    wrapped[name] = fn.bind(adapter);
  }

  // 保留对原 Adapter 的引用（只给内部测试/诊断用，不暴露给 Agent）
  Object.defineProperty(wrapped, '__scheduler', { value: scheduler, enumerable: false });
  Object.defineProperty(wrapped, '__adapter', { value: adapter, enumerable: false });
  return Object.freeze(wrapped);
}

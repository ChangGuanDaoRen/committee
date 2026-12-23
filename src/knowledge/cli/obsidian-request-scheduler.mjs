// Obsidian CLI 请求调度器（POC-11）。
//
// 解决的问题：每次知识查询都新起一个 CLI 进程。同一 Vault 上并发多个进程、
// 同一时刻重复查同一个问题，既慢又容易互相干扰。
//
// 职责（全部在**授权之后**，不承担权限判断）：
//   1. 同一 Vault 的写请求串行（互斥）
//   2. 同一 Vault 的读请求有界并发（默认 2）
//   3. 全局并发上限
//   4. 相同只读请求合并（in-flight coalescing）
//   5. 只读结果短 TTL 缓存（默认 3 秒）
//   6. 写入后主动失效该 Vault 的相关缓存
//   7. 指标：请求数 / 成功 / 失败 / 超时 / 平均 / P95 / 命中 / 合并 / 按 Vault
//
// 关键前提：**缓存不带权限语义**。调用方必须已经通过 Knowledge Policy Gate；
// 调度器只按「Vault + 命令 + 参数」缓存只读结果，不跨主体共享授权结论。
// 一旦写入发生，立即失效该 Vault 的缓存，避免读到写入前的旧值。

export const SCHEDULER_DEFAULTS = Object.freeze({
  readConcurrencyPerVault: 2,
  globalConcurrency: 6,
  cacheTtlMs: 3000,
  maxCacheEntries: 500,
});

export const SCHEDULER_ERROR = Object.freeze({
  ABORTED: 'OBSIDIAN_SCHEDULER_ABORTED',
  QUEUE_TIMEOUT: 'OBSIDIAN_SCHEDULER_QUEUE_TIMEOUT',
});

function schedulerError(code, message, details = null) {
  const err = new Error(message);
  err.code = code;
  err.details = details;
  return err;
}

/** 稳定化参数键：对象按 key 排序，避免同义请求无法合并/命中。 */
function stableKey(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(',')}}`;
}

function round(n) { return Math.round(n * 100) / 100; }

/**
 * 创建调度器。
 *
 * @param {object} [options]
 */
export function createObsidianRequestScheduler({
  readConcurrencyPerVault = SCHEDULER_DEFAULTS.readConcurrencyPerVault,
  globalConcurrency = SCHEDULER_DEFAULTS.globalConcurrency,
  cacheTtlMs = SCHEDULER_DEFAULTS.cacheTtlMs,
  maxCacheEntries = SCHEDULER_DEFAULTS.maxCacheEntries,
  now = () => Date.now(),
} = {}) {
  /** 每 Vault 的读并发计数与等待队列 */
  const vaultReadActive = new Map();
  const vaultReadQueue = new Map();
  /** 每 Vault 的写锁（promise 链） */
  const vaultWriteChain = new Map();
  let globalActive = 0;
  const globalQueue = [];
  /** 缓存：key → { value, expiresAt } */
  const cache = new Map();
  /** in-flight 合并：key → Promise */
  const inflight = new Map();
  /** 指标 */
  const metrics = {
    requested: 0,
    executed: 0,
    succeeded: 0,
    failed: 0,
    timedOut: 0,
    cacheHits: 0,
    coalesced: 0,
    aborted: 0,
    totalDurationMs: 0,
    durations: [],
    perVault: new Map(),
    perCommand: new Map(),
  };

  function bump(map, key) {
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  function recordDuration(ms, { vault, command, ok }) {
    metrics.totalDurationMs += ms;
    // 只保留最近 512 个样本计算 P95，避免无限增长
    metrics.durations.push(ms);
    if (metrics.durations.length > 512) metrics.durations.shift();
    const v = metrics.perVault.get(vault) ?? { count: 0, failed: 0 };
    v.count += 1;
    if (!ok) v.failed += 1;
    metrics.perVault.set(vault, v);
    const c = metrics.perCommand.get(command) ?? { count: 0, failed: 0 };
    c.count += 1;
    if (!ok) c.failed += 1;
    metrics.perCommand.set(command, c);
  }

  function p95() {
    if (metrics.durations.length === 0) return 0;
    const sorted = [...metrics.durations].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return round(sorted[idx]);
  }

  /** 槽位授予：**同步**占用计数（否则 pump 会把同一批槽位重复发出去）。 */
  function grantSlot(vault) {
    vaultReadActive.set(vault, (vaultReadActive.get(vault) ?? 0) + 1);
    globalActive += 1;
  }

  function removeFromQueues(vault, entry) {
    const queue = vaultReadQueue.get(vault);
    if (queue) {
      const i = queue.indexOf(entry);
      if (i >= 0) queue.splice(i, 1);
      if (queue.length === 0) vaultReadQueue.delete(vault);
    }
    const gi = globalQueue.indexOf(entry);
    if (gi >= 0) globalQueue.splice(gi, 1);
  }

  /** 把等待中的请求尽量放行（授予时同步计数）。 */
  function pump() {
    for (const [vault, queue] of [...vaultReadQueue.entries()]) {
      while (queue.length > 0
        && (vaultReadActive.get(vault) ?? 0) < readConcurrencyPerVault
        && globalActive < globalConcurrency) {
        const entry = queue.shift();
        const gi = globalQueue.indexOf(entry);
        if (gi >= 0) globalQueue.splice(gi, 1);
        entry.cleanup?.();
        grantSlot(vault);
        entry.resolve();
      }
      if (queue.length === 0) vaultReadQueue.delete(vault);
    }
  }

  /** 等待一个读槽位（每 Vault 上限 + 全局上限）。 */
  async function acquireReadSlot(vault, signal) {
    if (signal?.aborted) throw schedulerError(SCHEDULER_ERROR.ABORTED, '请求已取消');
    const active = vaultReadActive.get(vault) ?? 0;
    if (active < readConcurrencyPerVault && globalActive < globalConcurrency) {
      grantSlot(vault);
      return;
    }
    await new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, settled: false };
      if (!vaultReadQueue.has(vault)) vaultReadQueue.set(vault, []);
      vaultReadQueue.get(vault).push(entry);
      globalQueue.push(entry);
      if (signal) {
        const onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          // 必须把已取消的条目移出队列，否则它会一直占着位置并吞掉后续槽位
          removeFromQueues(vault, entry);
          reject(schedulerError(SCHEDULER_ERROR.ABORTED, '请求在排队时被取消'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
    });
    if (signal?.aborted) {
      // 已被取消但仍拿到槽位：立刻归还，避免漏槽
      releaseReadSlot(vault);
      throw schedulerError(SCHEDULER_ERROR.ABORTED, '请求已取消');
    }
  }

  function releaseReadSlot(vault) {
    vaultReadActive.set(vault, Math.max(0, (vaultReadActive.get(vault) ?? 0) - 1));
    globalActive = Math.max(0, globalActive - 1);
    pump();
  }

  /** 同一 Vault 写请求串行：在 promise 链上排队。 */
  async function withWriteLock(vault, fn) {
    const prev = vaultWriteChain.get(vault) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    vaultWriteChain.set(vault, prev.then(() => gate));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      // 清理空闲链，避免 Map 无限增长
      if (vaultWriteChain.get(vault) === gate) vaultWriteChain.delete(vault);
    }
  }

  function cacheKeyOf(vault, command, args) {
    return `${vault}\u0000${command}\u0000${stableKey(args ?? {})}`;
  }

  function getCached(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      cache.delete(key);
      return null;
    }
    return entry.value;
  }

  function setCached(key, value) {
    if (maxCacheEntries <= 0 || cacheTtlMs <= 0) return;
    if (cache.size >= maxCacheEntries) {
      // 简单 LRU：删掉最早的 key
      const first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
    cache.set(key, { value, expiresAt: now() + cacheTtlMs });
  }

  /** 失效某 Vault 的所有缓存（写入后调用）。 */
  function invalidateVault(vault) {
    let removed = 0;
    for (const key of [...cache.keys()]) {
      if (key.startsWith(`${vault}\u0000`)) { cache.delete(key); removed += 1; }
    }
    // 也丢掉该 Vault 的 in-flight 合并引用，避免读到写入前的旧结果
    for (const key of [...inflight.keys()]) {
      if (key.startsWith(`${vault}\u0000`)) inflight.delete(key);
    }
    return removed;
  }

  function invalidateAll() {
    const n = cache.size;
    cache.clear();
    inflight.clear();
    return n;
  }

  /**
   * 执行一次只读请求（带缓存与合并）。
   *
   * @param {object} input
   * @param {string} input.vault
   * @param {string} input.command 用于指标与缓存键
   * @param {object} [input.args]
   * @param {function} input.fn 实际执行（返回 Promise）
   * @param {boolean} [input.useCache=true]
   * @param {AbortSignal} [input.signal]
   */
  async function runRead({ vault, command, args = {}, fn, useCache = true, signal = null }) {
    metrics.requested += 1;
    const key = cacheKeyOf(vault, command, args);

    if (useCache) {
      const hit = getCached(key);
      if (hit !== null) {
        metrics.cacheHits += 1;
        return hit;
      }
      const pending = inflight.get(key);
      if (pending) {
        metrics.coalesced += 1;
        return pending;
      }
    }

    const promise = (async () => {
      await acquireReadSlot(vault, signal);
      const startedAt = now();
      try {
        const value = await fn();
        metrics.executed += 1;
        metrics.succeeded += 1;
        recordDuration(now() - startedAt, { vault, command, ok: true });
        if (useCache) setCached(key, value);
        return value;
      } catch (error) {
        metrics.executed += 1;
        metrics.failed += 1;
        if (error?.code === 'OBSIDIAN_CLI_TIMEOUT') metrics.timedOut += 1;
        if (error?.code === SCHEDULER_ERROR.ABORTED) metrics.aborted += 1;
        recordDuration(now() - startedAt, { vault, command, ok: false });
        throw error;
      } finally {
        releaseReadSlot(vault);
      }
    })();

    if (useCache) inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (useCache && inflight.get(key) === promise) inflight.delete(key);
    }
  }

  /**
   * 执行一次写请求（同 Vault 串行；完成后失效该 Vault 缓存）。
   */
  async function runWrite({ vault, command, fn }) {
    metrics.requested += 1;
    return withWriteLock(vault, async () => {
      const startedAt = now();
      try {
        const value = await fn();
        invalidateVault(vault);
        metrics.executed += 1;
        metrics.succeeded += 1;
        recordDuration(now() - startedAt, { vault, command, ok: true });
        return value;
      } catch (error) {
        invalidateVault(vault);
        metrics.executed += 1;
        metrics.failed += 1;
        recordDuration(now() - startedAt, { vault, command, ok: false });
        throw error;
      }
    });
  }

  /** 指标快照（不含正文、不含路径）。 */
  function getMetrics() {
    return Object.freeze({
      requested: metrics.requested,
      executed: metrics.executed,
      succeeded: metrics.succeeded,
      failed: metrics.failed,
      timedOut: metrics.timedOut,
      cacheHits: metrics.cacheHits,
      coalesced: metrics.coalesced,
      aborted: metrics.aborted,
      avgMs: metrics.executed === 0 ? 0 : round(metrics.totalDurationMs / metrics.executed),
      p95Ms: p95(),
      cacheEntries: cache.size,
      inflight: inflight.size,
      perVault: Object.freeze(Object.fromEntries(
        [...metrics.perVault.entries()].map(([v, m]) => [v, Object.freeze({ ...m })]),
      )),
      perCommand: Object.freeze(Object.fromEntries(
        [...metrics.perCommand.entries()].map(([c, m]) => [c, Object.freeze({ ...m })]),
      )),
    });
  }

  function resetMetrics() {
    metrics.requested = 0; metrics.executed = 0; metrics.succeeded = 0; metrics.failed = 0;
    metrics.timedOut = 0; metrics.cacheHits = 0; metrics.coalesced = 0; metrics.aborted = 0;
    metrics.totalDurationMs = 0; metrics.durations = [];
    metrics.perVault.clear(); metrics.perCommand.clear();
  }

  return Object.freeze({
    options: Object.freeze({
      readConcurrencyPerVault, globalConcurrency, cacheTtlMs, maxCacheEntries,
    }),
    runRead,
    runWrite,
    invalidateVault,
    invalidateAll,
    getMetrics,
    resetMetrics,
  });
}

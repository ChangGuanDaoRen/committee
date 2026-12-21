// 数据库访问适配层（POC-01）。
//
// 为什么要有这一层：node:sqlite 在 Node 26 仍是 Release Candidate，API 可能变化。
// 领域层（org-store）只依赖本文件导出的最小接口，不直接 import 'node:sqlite'。
// 将来换驱动（better-sqlite3、libsql、或正式版 node:sqlite）只改这一层。
//
// 设计取舍：
// - 只暴露 POC-01 真正用到的东西：打开/关闭、事务、执行、查询、完整性检查、备份。
// - 不做连接池、不做异步队列、不做 ORM；SQLite 单写事务 + busy_timeout 足够。
// - 错误统一包装成 DatabaseError，带 code / sqliteCode / sqliteMessage，便于上层判断。

import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/** 适配层错误。sqliteCode 保留 SQLite 原始错误码（如 5=busy, 1555=PK 冲突, 2067=唯一约束）。 */
export class DatabaseError extends Error {
  constructor(message, { code = 'DB_ERROR', sqliteCode = null, sqliteMessage = null, cause = null } = {}) {
    super(message);
    this.name = 'DatabaseError';
    this.code = code;
    this.sqliteCode = sqliteCode;
    this.sqliteMessage = sqliteMessage;
    if (cause) this.cause = cause;
  }
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

/** 把 node:sqlite 抛出的错误转成 DatabaseError，并归类。 */
function wrapSqliteError(error, context) {
  if (error instanceof DatabaseError) return error;
  const sqliteCode = Number.isInteger(error?.errcode) ? error.errcode : null;
  const sqliteMessage = typeof error?.message === 'string' ? error.message : String(error);
  let code = 'DB_ERROR';
  if (sqliteCode === SQLITE_BUSY) code = 'DB_BUSY';
  else if (sqliteCode === SQLITE_LOCKED) code = 'DB_LOCKED';
  else if (sqliteCode === SQLITE_CONSTRAINT_PRIMARYKEY) code = 'DB_CONSTRAINT_PRIMARY_KEY';
  else if (sqliteCode === SQLITE_CONSTRAINT_UNIQUE) code = 'DB_CONSTRAINT_UNIQUE';
  else if (/malformed|not a database/i.test(sqliteMessage)) code = 'DB_CORRUPT';
  return new DatabaseError(`${context}: ${sqliteMessage}`, { code, sqliteCode, sqliteMessage, cause: error });
}

/**
 * 打开一个 SQLite 数据库。
 *
 * @param {string} file 数据库文件路径，或 ':memory:'。
 * @param {object} [options]
 * @param {boolean} [options.readOnly=false] 只读打开（用于备份校验、损坏检查）。
 * @param {number} [options.busyTimeoutMs=5000] 写锁等待上限，超时抛 DB_BUSY。
 * @param {boolean} [options.wal=true] 是否启用 WAL（内存库不支持，自动跳过）。
 * @returns {OrgStoreDatabase}
 */
export function openDatabase(file, options = {}) {
  const { readOnly = false, busyTimeoutMs = 5000, wal = true } = options;
  if (typeof file !== 'string' || file === '') {
    throw new DatabaseError('数据库路径不能为空', { code: 'DB_INVALID_PATH' });
  }
  const inMemory = file === ':memory:';
  if (!inMemory && !readOnly) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }

  let db;
  try {
    db = new DatabaseSync(file, { readOnly, timeout: busyTimeoutMs });
  } catch (error) {
    throw wrapSqliteError(error, `打开数据库失败（${file}）`);
  }

  const handle = {
    file,
    readOnly,
    get isOpen() { return db !== null; },

    /** 执行不返回结果的 SQL（建表、PRAGMA）。 */
    exec(sql) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      try { db.exec(sql); }
      catch (error) { throw wrapSqliteError(error, '执行 SQL 失败'); }
    },

    /** 执行一条写语句，返回 { changes, lastInsertRowid }。 */
    run(sql, ...params) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      try { return db.prepare(sql).run(...params); }
      catch (error) { throw wrapSqliteError(error, '写入失败'); }
    },

    /** 取第一行；没有则返回 undefined。 */
    get(sql, ...params) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      try { return db.prepare(sql).get(...params); }
      catch (error) { throw wrapSqliteError(error, '查询失败'); }
    },

    /** 取全部行。 */
    all(sql, ...params) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      try { return db.prepare(sql).all(...params); }
      catch (error) { throw wrapSqliteError(error, '查询失败'); }
    },

    /**
     * 在一个写事务里执行 fn。
     * 使用 BEGIN IMMEDIATE：进入即申请写锁，避免「先读后写」的升级死锁。
     * fn 抛错则回滚并原样抛出；成功则提交。
     *
     * 必须是同步回调。传入 async 函数会抛 DB_ASYNC_TRANSACTION_UNSUPPORTED：
     * 否则 fn 返回的 Promise 会被当成普通返回值，COMMIT 在 await 之前就执行，
     * 后续异步操作会跑到事务外，事务语义静默失效。
     */
    transaction(fn, { immediate = true } = {}) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      if (typeof fn !== 'function') {
        throw new DatabaseError('transaction 需要回调函数', { code: 'DB_INVALID_ARGUMENT' });
      }
      if (fn.constructor && fn.constructor.name === 'AsyncFunction') {
        throw new DatabaseError(
          'transaction 不支持异步回调：COMMIT 会在 await 之前执行，事务语义会失效',
          { code: 'DB_ASYNC_TRANSACTION_UNSUPPORTED' },
        );
      }
      if (db.isTransaction) {
        throw new DatabaseError('不支持嵌套事务', { code: 'DB_NESTED_TRANSACTION' });
      }
      try { db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN'); }
      catch (error) { throw wrapSqliteError(error, '开启事务失败'); }
      let result;
      try {
        result = fn(handle);
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* 事务可能已被 SQLite 自动回滚 */ }
        // 事务体内抛出的错误：领域错误（OrgStoreError，code 以 ORG_ 开头）必须原样上抛，
        // 错误码不能被适配层改写；SQLite 原始错误（ERR_SQLITE_ERROR）才需要包装分类。
        if (error instanceof DatabaseError) throw error;
        // 领域错误原样上抛，错误码不能被适配层改写：
        //   ORG_*  —— 组织事实域
        //   RUN_*  —— Runtime Run 事实域
        //   JOURNAL_* —— 工具执行事实域
        if (typeof error?.code === 'string'
          && (error.code.startsWith('ORG_') || error.code.startsWith('RUN_')
            || error.code.startsWith('JOURNAL_') || error.code.startsWith('KNOWLEDGE_'))) {
          throw error;
        }
        throw wrapSqliteError(error, '事务执行失败');
      }
      // 回调若返回 thenable（如非 AsyncFunction 但内部返回 Promise），同样拒绝：
      // 此时副作用已经发生，只能回滚并报错，绝不提交半截事务。
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
        throw new DatabaseError(
          'transaction 回调返回了 Promise：事务已回滚，请改用同步回调',
          { code: 'DB_ASYNC_TRANSACTION_UNSUPPORTED' },
        );
      }
      try { db.exec('COMMIT'); }
      catch (error) { throw wrapSqliteError(error, '提交事务失败'); }
      return result;
    },

    /** 读取 PRAGMA user_version（数据库结构版本）。 */
    getUserVersion() {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      try { return db.prepare('PRAGMA user_version').get().user_version; }
      catch (error) { throw wrapSqliteError(error, '读取 user_version 失败'); }
    },

    /** 写入 PRAGMA user_version。只能写整数（SQLite 限制）。 */
    setUserVersion(version) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      if (!Number.isInteger(version) || version < 0) {
        throw new DatabaseError('user_version 必须是非负整数', { code: 'DB_INVALID_ARGUMENT' });
      }
      try { db.exec(`PRAGMA user_version=${version}`); }
      catch (error) { throw wrapSqliteError(error, '写入 user_version 失败'); }
    },

    /** 完整性检查：返回 { ok, rows }。ok=false 表示有损坏，调用方不得自动清库。 */
    integrityCheck({ quick = false } = {}) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      const pragma = quick ? 'PRAGMA quick_check' : 'PRAGMA integrity_check';
      let rows;
      try { rows = db.prepare(pragma).all(); }
      catch (error) { throw wrapSqliteError(error, '完整性检查失败'); }
      const values = rows.map((row) => row[Object.keys(row)[0]]);
      return { ok: values.length === 1 && values[0] === 'ok', rows: values };
    },

    /** 外键检查：返回违反外键的行（空数组表示无违反）。 */
    foreignKeyCheck() {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      try { return db.prepare('PRAGMA foreign_key_check').all(); }
      catch (error) { throw wrapSqliteError(error, '外键检查失败'); }
    },

    /**
     * 备份到目标文件。使用 SQLite 在线备份 API（VACUUM INTO 之外的官方方式），
     * 不中断读写、不要求关闭数据库。
     */
    async backupTo(target) {
      if (!db) throw new DatabaseError('数据库已关闭', { code: 'DB_CLOSED' });
      if (typeof target !== 'string' || target === '') {
        throw new DatabaseError('备份目标路径不能为空', { code: 'DB_INVALID_PATH' });
      }
      const absolute = path.resolve(target);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      try {
        await sqliteBackup(db, absolute);
      } catch (error) {
        throw wrapSqliteError(error, `备份失败（${absolute}）`);
      }
      return { file: absolute, bytes: fs.statSync(absolute).size };
    },

    close() {
      if (!db) return;
      try { db.close(); } finally { db = null; }
    },
  };

  // 打开即设定运行参数：WAL 提升并发读、busy_timeout 让写冲突排队而不是立刻失败、
  // foreign_keys 默认开启（SQLite 默认是关的，容易踩坑）。
  if (!readOnly) {
    if (wal && !inMemory) handle.exec('PRAGMA journal_mode=WAL');
    handle.exec(`PRAGMA busy_timeout=${Number(busyTimeoutMs)}`);
    handle.exec('PRAGMA foreign_keys=ON');
  }
  handle.exec(`PRAGMA busy_timeout=${Number(busyTimeoutMs)}`);

  return handle;
}

export const SQLITE_CODES = Object.freeze({
  BUSY: SQLITE_BUSY,
  LOCKED: SQLITE_LOCKED,
  CONSTRAINT_PRIMARY_KEY: SQLITE_CONSTRAINT_PRIMARYKEY,
  CONSTRAINT_UNIQUE: SQLITE_CONSTRAINT_UNIQUE,
});

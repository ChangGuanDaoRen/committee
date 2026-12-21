// 测试专用辅助：故意提供「能绕过只追加保护」的入口。
//
// 为什么需要它：3.1 要求证明「正常 API 改不了历史事件」，
// 同时又要求测试能构造「投影被改坏」「历史被篡改」这类场景。
// 把危险能力集中在这里，而不是让 openOrgStore 对外暴露 db。
//
// 生产代码不得 import 本文件。

import { openOrgStore } from '../../src/persistence/org-store.mjs';

/** 打开一个允许拿到原始连接（可绕过触发器）的 store。 */
export function openStoreWithRawAccess(options) {
  return openOrgStore({ ...options, allowUnsafeRawAccess: true });
}

/**
 * 绕过触发器改历史事件：用于证明「触发器之外还有人能改」这件事的边界。
 * 先删触发器，再改数据，再把触发器装回去。
 */
export function forceMutateEvent(store, sql, ...params) {
  const db = store.__rawDatabaseForTests;
  if (!db) throw new Error('需要 openStoreWithRawAccess 打开的 store');
  db.exec('DROP TRIGGER IF EXISTS trg_org_event_no_update');
  db.exec('DROP TRIGGER IF EXISTS trg_org_event_no_delete');
  try {
    return db.run(sql, ...params);
  } finally {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_org_event_no_update
      BEFORE UPDATE ON org_event
      BEGIN
        SELECT RAISE(ABORT, 'ORG_EVENT_APPEND_ONLY: org_event 不允许 UPDATE');
      END;
      CREATE TRIGGER IF NOT EXISTS trg_org_event_no_delete
      BEFORE DELETE ON org_event
      BEGIN
        SELECT RAISE(ABORT, 'ORG_EVENT_APPEND_ONLY: org_event 不允许 DELETE');
      END;
    `);
  }
}

/** 直接用原始连接执行任意 SQL（改投影、制造脏数据用）。 */
export function rawExec(store, sql, ...params) {
  const db = store.__rawDatabaseForTests;
  if (!db) throw new Error('需要 openStoreWithRawAccess 打开的 store');
  if (params.length > 0) return db.run(sql, ...params);
  return db.exec(sql);
}

/** 读原始连接（只读用途）。 */
export function rawQuery(store, sql, ...params) {
  const db = store.__rawDatabaseForTests;
  if (!db) throw new Error('需要 openStoreWithRawAccess 打开的 store');
  return db.all(sql, ...params);
}

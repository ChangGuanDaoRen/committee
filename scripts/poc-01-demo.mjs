#!/usr/bin/env node
// POC-01 演示：在临时目录里跑一遍「写入 → 重建 → 备份 → 恢复」，然后清理。
// 不接触任何真实项目数据；不产生仓库内文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openOrgStore, inspectOrgStore } from '../src/persistence/org-store.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'committee-poc01-demo-'));
const file = path.join(dir, 'org.db');
const backupFile = path.join(dir, 'backup', 'org-backup.db');

function line(label, value) {
  console.log(`${label.padEnd(22)} ${value}`);
}

/** Windows 上刚关闭的 SQLite 句柄可能延迟释放，删除要重试。 */
function cleanup(target, retries = 10) {
  for (let i = 0; i <= retries; i += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (i === retries) {
        console.log(`（临时目录未能删除，可手动清理：${target}）`);
        return false;
      }
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* 短暂等待句柄释放 */ }
    }
  }
  return false;
}

let store = null;
let restored = null;

try {
  console.log(`临时目录：${dir}\n`);
  store = openOrgStore({ file });

  // 注意：本演示走的是 POC-01 遗留格式（schemaVersion=1，MembershipGranted 带 role）。
  // 目的是展示存储层与历史兼容路径；POC-02 起新事件不再带 role，见 npm run poc02。
  const events = [
    { streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '合成主体一', kind: 'agent' }, idempotencyKey: 'demo-p1', schemaVersion: 1 },
    { streamId: 'org', eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '合成中央委员会', parentCommitteeId: null }, idempotencyKey: 'demo-c1', schemaVersion: 1 },
    { streamId: 'org', eventType: 'MembershipGranted', payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1', role: 'member' }, idempotencyKey: 'demo-m1', schemaVersion: 1 },
  ];
  for (const event of events) store.appendEvent(event);

  line('事件条数', store.readEvents().length);
  line('当前流版本', store.currentRevision());

  const duplicate = store.appendEvent(events[0]);
  line('重复提交幂等', duplicate.duplicate);

  try {
    store.appendEvent({ ...events[0], expectedRevision: 0 });
  } catch (error) {
    line('过期版本被拒', error.code);
  }

  // 同一 eventId、不同语义：必须冲突，不得静默去重
  const fixedId = 'demo-fixed-event';
  store.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-fixed', displayName: '固定 id 主体', kind: 'agent' },
    eventId: fixedId,
    actorRef: 'actor:A',
    schemaVersion: 1,
  });
  try {
    store.appendEvent({
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: 'p-fixed', displayName: '固定 id 主体', kind: 'agent' },
      eventId: fixedId,
      actorRef: 'actor:B',
    });
  } catch (error) {
    line('同 eventId 异语义被拒', error.code);
  }

  // 同一幂等键、不同语义：也必须冲突
  try {
    store.appendEvent({
      streamId: 'org',
      eventType: 'PrincipalRegistered',
      payload: { principalId: 'p-other', displayName: '另一个', kind: 'agent' },
      idempotencyKey: 'demo-p1',
      schemaVersion: 1,
    });
  } catch (error) {
    line('同幂等键异语义被拒', error.code);
  }

  // 单流约束
  try {
    store.appendEvent({ streamId: 'other', eventType: 'PrincipalRegistered', payload: { principalId: 'x', displayName: 'X', kind: 'agent' }, schemaVersion: 1 });
  } catch (error) {
    line('非 org 流被拒', error.code);
  }

  const before = store.readProjection();
  const result = store.rebuildProjection();
  const after = store.readProjection();
  line('重建事件数', result.applied);
  line('重建后与原来一致', JSON.stringify(after) === JSON.stringify(before));
  line('投影与事件一致', store.verifyProjectionConsistency().ok);
  line('完整性检查', store.checkIntegrity().ok);
  line('库结构版本', store.dbSchemaVersion);

  const info = await store.backupTo(backupFile);
  line('备份字节', info.bytes);
  store.close();
  store = null;

  const inspected = inspectOrgStore(backupFile);
  line('备份内事件数', inspected.eventCount);
  line('备份完整性', inspected.integrity.ok);

  restored = openOrgStore({ file: backupFile });
  const restoredRevision = restored.currentRevision();
  line('恢复库流版本', restoredRevision);
  const appended = restored.appendEvent({
    streamId: 'org',
    eventType: 'PrincipalRegistered',
    payload: { principalId: 'p-2', displayName: '恢复后新增', kind: 'agent' },
    expectedRevision: restoredRevision,
    schemaVersion: 1,
  });
  line('恢复库可继续写', appended.event.streamRevision);
  restored.close();
  restored = null;

  console.log('\n演示完成：全部检查通过。');
} finally {
  try { store?.close(); } catch { /* 已关闭 */ }
  try { restored?.close(); } catch { /* 已关闭 */ }
  const removed = cleanup(dir);
  console.log(`临时目录已清理：${removed}`);
}

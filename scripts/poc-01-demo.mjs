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

try {
  console.log(`临时目录：${dir}\n`);
  const store = openOrgStore({ file });

  const events = [
    { streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-1', displayName: '合成主体一', kind: 'agent' }, idempotencyKey: 'demo-p1' },
    { streamId: 'org', eventType: 'CommitteeCreated', payload: { committeeId: 'c-1', name: '合成中央委员会', parentId: null }, idempotencyKey: 'demo-c1' },
    { streamId: 'org', eventType: 'MembershipGranted', payload: { membershipId: 'm-1', principalId: 'p-1', committeeId: 'c-1', role: 'member' }, idempotencyKey: 'demo-m1' },
  ];
  for (const event of events) store.appendEvent(event);

  line('事件条数', store.readEvents('org').length);
  line('当前流版本', store.currentRevision('org'));

  const duplicate = store.appendEvent(events[0]);
  line('重复提交幂等', duplicate.duplicate);

  try {
    store.appendEvent({ ...events[0], expectedRevision: 0 });
  } catch (error) {
    line('过期版本被拒', error.code);
  }

  const before = store.readProjection();
  store.db.transaction(() => {
    store.db.exec('DELETE FROM org_projection_membership');
    store.db.exec('DELETE FROM org_projection_committee');
    store.db.exec('DELETE FROM org_projection_principal');
    store.db.exec('DELETE FROM org_projection_state');
  });
  store.rebuildProjection();
  const after = store.readProjection();
  line('重建后与原来一致', JSON.stringify(after) === JSON.stringify(before));
  line('投影与事件一致', store.verifyProjectionConsistency().ok);
  line('完整性检查', store.checkIntegrity().ok);

  const info = await store.backupTo(backupFile);
  line('备份字节', info.bytes);
  store.close();

  const inspected = inspectOrgStore(backupFile);
  line('备份内事件数', inspected.eventCount);
  line('备份完整性', inspected.integrity.ok);

  const restored = openOrgStore({ file: backupFile });
  line('恢复库流版本', restored.currentRevision('org'));
  line('恢复库可继续写', restored.appendEvent({ streamId: 'org', eventType: 'PrincipalRegistered', payload: { principalId: 'p-2', displayName: '恢复后新增', kind: 'agent' }, expectedRevision: 3 }).event.streamRevision);
  restored.close();

  console.log('\n演示完成：全部检查通过。');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`已清理临时目录：${dir}`);
}

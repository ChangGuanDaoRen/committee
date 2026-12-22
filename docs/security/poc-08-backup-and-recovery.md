# POC-08：备份与恢复安全说明

> 状态：**统一备份与 Restore Staging 已实现并通过 24 项测试；Apply Restore 未实现**
> 最后核实：2026-12-22

---

## 1. 覆盖范围

| Store | 备份方式 | 一致性保证 |
|---|---|---|
| `org.db` | SQLite 在线备份 API | quiesce + 单库快照 |
| `tool-journal.db` | 同上 | 同上 |
| `runtime.db` | 同上 | 同上 |
| `knowledge.db` | 同上 | 同上 |
| `auth.db` | 同上 | 同上 |
| Knowledge Blob | 内容寻址目录逐文件复制 | 逐文件 SHA-256 |
| Runtime Artifact | 同上 | 逐文件 SHA-256 |
| 密钥元数据 | Key ID 记入 Manifest | KEK 本体**不进**备份 |

---

## 2. 一致性机制

### 2.1 为什么不能直接复制文件

SQLite 用 WAL：最新提交可能只在 `-wal` 文件里。直接复制主文件会：
- 丢失未 checkpoint 的事务
- 读到撕裂页（复制过程中有写入）

因此用 SQLite 官方在线备份 API（`sqliteBackup`），它内部处理 WAL 与一致性。

### 2.2 Quiesce 协调器

```js
quiesce.acquire()   // 阻止新写入
await quiesce.drain()  // 等待 acquire 之前已进入的在途写
// ... 快照 ...
quiesce.release()
```

**诚实的边界**：这是**本进程内**的协作锁。它不阻止其他进程写入。

前提是单机单 Writer（ADR-IMPL-001：每个 `MY_AGENT_HOME` 只允许一个 Writer）。多进程并发写不在防护范围。

### 2.3 已知的一致性缺口

备份期间若另一个进程写入，跨 Store 引用可能不一致。当前**不检测**这种情况。

缓解：`Manifest` 记录每个 Store 的 `revision`。恢复后可以比对 revision 是否与备份时一致。

---

## 3. Manifest 与防篡改

### 3.1 字段

```json
{
  "manifestVersion": 1,
  "backupId": "bkp-...",
  "createdAt": "...",
  "applicationVersion": "0.8.0",
  "encrypted": true,
  "quiesce": { "acquiredAtMs": 0, "drainWaitedMs": 0 },
  "stores": {
    "org": { "revision": 42, "dbSchemaVersion": 5, "encryption": {...} }
  },
  "files": [
    { "kind": "database", "store": "org", "relativePath": "...",
      "size": 123, "sha256": "...", "encrypted": true, "keyId": "kek-..." }
  ],
  "totals": { "fileCount": 5, "bytes": 12345 },
  "hmac": { "algorithm": "hmac-sha256", "keyId": "kek-...", "value": "..." }
}
```

### 3.2 HMAC

- 算法：HMAC-SHA256
- 密钥：由 Key Provider 的 KEK 派生（受 DPAPI 保护）
- 覆盖：规范化 JSON（`canonicalJson`，键排序稳定）
- 校验：`timingSafeEqual`

**改任一字段都会使 HMAC 失效**（测试 `BK24` 验证了 4 种改法）。

### 3.3 未签名备份

若 Key Provider 不可用，备份仍可创建但**无 HMAC**。恢复时 `hmacVerified` 返回 `false`——**不标记为可信**。

---

## 4. 加密

数据库快照用 AES-256-GCM 信封加密：

- 每个快照独立随机 DEK
- DEK 由 KEK 包装
- AAD 绑定 `backup:<backupId>:<store>`
- 明文 Hash 记入 Manifest 用于校验

**Blob 与 Artifact 不二次加密**：它们在知识库里已经是加密的（`encrypted-content-store`）。

**KEK 本体不进备份**：备份里只有 Key ID。这意味着：

| 场景 | 能否恢复 |
|---|---|
| 同一 Windows 用户、同一设备 | 能 |
| 换 Windows 用户 | **不能**（DPAPI CurrentUser） |
| 换设备 | **不能**（除非同时迁移 DPAPI 密钥，当前未实现） |

---

## 5. 恢复：两阶段

### 5.1 Restore Staging（已实现）

```
1. 读 manifest.json
2. 校验 manifestVersion
3. 校验 HMAC（若有）
4. 逐文件校验 size 与 SHA-256
5. 解密数据库快照到 staging 目录
6. 打开每个数据库，校验 user_version 与 integrity_check
7. 返回 applied: false
```

**校验阶段就失败 → staging 目录里不会有任何可用数据库文件**（测试 `BK17` 验证）。

### 5.2 Apply Restore（未实现）

正式覆盖现有数据必须由你单独执行：

```
1. 停掉控制台
2. 备份当前数据目录（再备份一次）
3. 用 staging 内容替换（或切换到版本化数据目录）
4. 启动并验证
```

**本系统不提供自动覆盖命令。**

---

## 6. 恢复测试覆盖

| 场景 | 测试 | 结果 |
|---|---|---|
| 正常恢复 | BK1、BK6 | pass |
| 单文件篡改 | BK7 | pass（拒绝） |
| Manifest 篡改 | BK8、BK24 | pass（HMAC 失效） |
| 备份文件缺失 | BK9、BK17 | pass（拒绝） |
| 错误密钥 | BK10 | pass（拒绝） |
| 密钥轮换后恢复 | BK16 | pass |
| 恢复目标非空 | BK11 | pass（拒绝） |
| 缺少 Manifest | BK12 | pass（拒绝） |
| 非法版本 | BK13 | pass（拒绝） |
| 未签名备份 | BK14、BK15 | pass |
| 数据库损坏 | 部分（integrity_check） | pass |

### 未覆盖的场景

| 场景 | 状态 |
|---|---|
| 中途断电 | **未测试**（需要真实断电或进程 kill） |
| 恢复过程中磁盘满 | **未测试** |
| 多 Store revision 不一致检测 | **未实现** |
| 跨 Windows 用户恢复 | **不可能**（DPAPI 限制） |

---

## 7. 已知风险

| 风险 | 级别 | 说明 |
|---|---|---|
| 跨用户/跨设备无法恢复 | **High** | DPAPI CurrentUser 的必然结果。需设计密钥导出方案 |
| 备份期间多进程写入导致不一致 | **Medium** | 单 Writer 前提，未检测 |
| 无自动 Apply Restore | **Medium** | 有意设计，但增加了人工出错风险 |
| 断电未测试 | **Medium** | 原子写覆盖了文件级，但多文件整体一致性未验证 |
| Manifest 不含跨 Store 引用校验 | **Medium** | 恢复后不检查 Run→Artifact、Knowledge→Blob 引用完整性 |

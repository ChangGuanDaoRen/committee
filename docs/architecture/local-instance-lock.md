# 架构：单实例数据目录锁

> 最后核实：2026-12-23
> 实现：`src/runtime/lock/process-data-dir-lock.mjs`

## 1. 为什么需要

SQLite + 文件系统 Blob 的一致模型假设**单 Writer**。
两个 Committee 实例同时打开同一数据目录，跨 Store 一致性无法保证（备份、Restore Apply、Outbox 派发都会错乱）。

POC-09 只做了进程内 Quiesce；POC-10 补上进程级锁。

## 2. 方案

```
<dataDir>/.committee-instance/
  instance.json    { schemaVersion, instanceId, pid, processStartedAt,
                     createdAt, heartbeatAt, applicationVersion, dataDirIdentity }
```

竞争点用 `mkdir`（NTFS 与 POSIX 上都是原子的），避免「先检查再创建」的 TOCTOU。

记录写入用 `wx`（不存在才创建），写入失败会收回刚建的目录。

## 3. 状态

| 状态 | 含义 | 能否自动接管 |
|---|---|---|
| `free` | 无锁 | — |
| `held` | PID 存活且心跳新鲜 | 否 |
| `held_stale_heartbeat` | PID 存活但心跳过期（PID 复用或进程挂起） | **否**（需人工核验 + `--force`） |
| `stale` | PID 已确认不存在 | 否，必须 `instance:recover --confirm-instance-id` |
| `corrupt` | 锁目录存在但记录缺失/损坏 | **否**，fail-closed |

## 4. 为什么不按时长自动接管

心跳过期只能说明「可能死了」：

- PID 可能被操作系统复用给另一个进程
- 进程可能只是被调度挂起
- 机器休眠后心跳会大段缺失

自动接管 = 两个 Writer 同时写 = 数据损坏。因此一律要求人工确认。

## 5. 人工恢复

```bash
npm run instance:status  -- --home <dir>
npm run instance:inspect -- --home <dir>
npm run instance:recover -- --home <dir> --confirm-instance-id <精确 ID> [--force]
```

要求：

- `--confirm-instance-id` 必须与当前记录完全一致
- PID 存活时必须再加 `--force`（工具不会杀进程）
- 记录缺失时必须确认 `(missing)`

## 6. 集成范围

`openCommittee` 默认开锁（生产与 test_only 都一样）。开锁发生在**打开任何 Store 之前**，
释放发生在**所有 Store 关闭之后**。

显式 `instanceLock: false` 只用于确实需要多连接同目录的存储层测试（例如验证 SQLite 并发仲裁）。
这不是放宽安全门槛：这类测试验证的是底层存储行为，锁行为由 `tests/lock/` 单独覆盖。

## 7. 不暴露路径

`inspect()` 只返回 `dataDirIdentity`（路径的 SHA-256 前缀）、PID、心跳、状态；
不返回绝对路径，避免出现在 API / 日志 / 界面。

## 8. 已知限制

- 锁是**本机文件系统**锁，不覆盖网络文件系统（SMB/NFS 的 mkdir 原子性不保证）。
- 不防止同一进程内多个 `openCommittee` 调用（它们会互相争锁，第二个失败）。
- 不自动清理崩溃残留——这是有意的（见第 4 节）。

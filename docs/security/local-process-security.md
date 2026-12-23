# 本机进程安全

> 最后核实：2026-12-23

## 1. 单 Writer 是安全前提

数据目录同时被两个进程写入时：

- SQLite 事务仍然原子，但跨数据库（org / runtime / knowledge / journal / auth）没有全局事务
- 备份可能在两个写事务之间取样 → 备份不一致
- Restore Apply 的目录切换会与另一个 Writer 打架
- Outbox 派发可能出现重复执行

因此 POC-10 默认开锁，且**锁失败即拒绝启动**（fail-closed）。

## 2. 不自动接管

| 观察 | 动作 |
|---|---|
| 心跳新鲜 + PID 存活 | 拒绝（正常占用） |
| 心跳过期 + PID 存活 | 拒绝，标 `held_stale_heartbeat`，需人工 + `--force` |
| 心跳过期 + PID 已死 | 拒绝，需人工 `--confirm-instance-id` |
| 记录缺失/损坏 | 拒绝，需人工确认 `(missing)` |

绝不自动杀进程、自动删锁、自动接管不确定的锁。

## 3. 锁不泄漏路径

`inspect()` 只返回 `dataDirIdentity`（SHA-256 前缀）。API `/api/v1/operations/instance` 同样不含路径。

## 4. 与备份/恢复的关系

- 备份 Quiesce 是进程内协调器；跨进程由数据目录锁保证只有一个 Writer。
- Restore Apply 的 Preflight 要求无活动 Run、无运行容器；执行时应持有数据目录锁。
- 锁在 `close()` 中最后释放：先停所有 Store，再放锁，避免「锁已放、写未完」。

## 5. 残余风险

- 网络文件系统（SMB/NFS）的 `mkdir` 原子性不保证 → 不要把数据目录放在网络盘。
- 同一用户下的恶意进程可以直接删除锁目录（文件系统权限问题，不是锁能解决的）。
- 锁不防御「进程内任意代码执行」——那需要 OS 级隔离（本阶段没有）。

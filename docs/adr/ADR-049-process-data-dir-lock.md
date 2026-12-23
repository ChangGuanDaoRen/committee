# ADR-049：单实例数据目录锁用 mkdir 原子竞争

- 状态：已实施（POC-10）
- 日期：2026-12-23

## 决策

用 `<dataDir>/.committee-instance/` 目录的 `mkdir` 做原子竞争，记录 `instanceId` / `pid` / 心跳。
不按时长自动接管；人工恢复必须精确 `--confirm-instance-id`。

## 理由

1. `mkdir` 在 NTFS/POSIX 上原子，没有 TOCTOU 窗口。
2. 心跳过期不等于进程死亡（PID 复用、进程挂起、机器休眠）。
3. 两个 Writer 同时写会损坏跨 Store 一致性 → 宁可拒绝启动。

## 代价

- 崩溃后需要人工恢复（有意的）。
- 网络文件系统不适用。

## 验证

IL1–IL24。

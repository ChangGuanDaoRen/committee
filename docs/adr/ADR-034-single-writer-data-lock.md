# ADR-034：单 Writer 数据目录锁

- 状态：已实施（POC-09，Quiesce 层）；进程级锁文件待 POC-10
- 日期：2026-12-22

## 背景

POC-08 的备份 Quiesce 是**进程内**协作锁，不阻止其他进程写入。
若两个 Committee 实例同时打开同一数据目录，跨 Store 一致性无法保证。

## 决策

1. 明确采用单实例、单 Writer 模型。
2. 备份 Quiesce 升级为跨组件写入协调器（覆盖 Org / Journal / Runtime / Knowledge / Auth / Blob / Artifact）。
3. 进程级锁文件（PID + 启动时间 + Instance ID + Lease）列入 POC-10。

## 理由

1. 单 Writer 是 SQLite + 文件系统 Blob 的最简一致模型。
2. 多 Writer 需要分布式锁或真正的 MVCC，超出当前复杂度预算。
3. 明确声明限制，比假装支持并发更安全。

## 代价

- 不能水平扩展。
- 需要用户保证只启动一个实例。

## 验证

BK18–BK21（Quiesce 行为）；进程级锁待实现。

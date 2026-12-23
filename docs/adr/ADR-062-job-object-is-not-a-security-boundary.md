# ADR-062：Job Object 不能替代安全边界

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

Job Object 只负责资源限制（进程数/内存）与生命周期（KILL_ON_JOB_CLOSE），
**不**承担文件系统或网络隔离；隔离由 AppContainer 提供。

## 理由

Job Object 不限制文件访问或网络；把它当安全边界会产生虚假安全感。

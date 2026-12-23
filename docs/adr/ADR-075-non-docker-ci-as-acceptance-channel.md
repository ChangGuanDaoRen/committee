# ADR-075：非 Docker CI 是本阶段验收主通道

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

POC-11.1 验收以 `poc11-non-docker.yml`（Windows + Linux）为主；
原有 `poc09-ci.yml` 的 Docker Job 及其失败单列 out of scope
（`DOCKER_INTEGRATION_NOT_RUN_OR_FAILED_OUT_OF_SCOPE`）。
不修改 Docker 源码、Docker 测试、Docker workflow 来制造绿色。

## 理由

Docker 失败（DNS 未隔离、宿主敏感路径可见、rootfs 无法确认）是**真实安全失败**，
不能改写为「本机没装 Docker 所以没问题」。非 Docker CI 只要能独立、稳定地证明
本阶段的所有断言就足够；两个信号必须分开报告。

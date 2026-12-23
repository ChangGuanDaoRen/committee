# ADR-065：非 Docker 测试是独立定义

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

`test:non-docker` 按路径排除 `tests/docker/**` 与
`tests/sandbox/docker-integration.test.mjs`，其余测试全部运行、不 skip。
CI 用独立 workflow（poc11-non-docker.yml）分别报 Windows/Linux 非 Docker 结果，
Docker 结果单列为 out of scope。

## 理由

把 skip 混在「全量」里会让绿色失去含义。两个状态必须分开报。

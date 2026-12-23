# 非 Docker 测试说明

> 最后核实：2026-12-23

## 定义

`npm run test:non-docker` 通过 `scripts/test-non-docker.mjs` 按路径排除：

- `tests/docker/**`
- `tests/sandbox/docker-integration.test.mjs`

其余 `.test.mjs` 全部纳入、全部真跑、不跳过。
Docker 代码、Docker 测试文件、既有 Docker workflow 都不修改。

## CI

`.github/workflows/poc11-non-docker.yml`：Windows 与 Linux 各跑一次非 Docker 测试 + 演示。
**不调用 Docker**；与既有 Docker workflow 互不影响。

## 为什么单独一个入口

`npm test` 若混入 skip，全绿会让人误以为「什么都验证过了」。
这里把 Docker 相关文件显式排除，剩下的每一个都必须通过。

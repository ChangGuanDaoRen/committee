# ADR-066：非 Docker CI 必须先 npm ci

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

`poc11-non-docker.yml` 的 Windows/Linux Job 必须在跑测试前执行 `npm ci`
（配 `setup-node` 的 npm 缓存）。不依赖本机已有 node_modules，不跳过认证依赖测试
（`@simplewebauthn/server` 是唯一运行时依赖，locked 在 package-lock.json）。

## 理由

缺 `npm ci` 导致 `ERR_MODULE_NOT_FOUND`，让 CI 信号失真——那不是业务缺陷，
但必须修。不修的话「CI 挂了」无法区分代码问题与环境问题。

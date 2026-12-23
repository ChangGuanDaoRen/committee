# ADR-042：禁止 `eval` 与开发者接口

- 状态：已实施（POC-10）
- 日期：2026-12-23

## 决策

`eval`、`dev:cdp`、`dev:console`、`dev:debug`、`dev:dom` 等开发者接口一律禁止，
即使官方 CLI 支持也不开放给 Agent。

## 理由

1. `eval` 等于任意 JavaScript 执行 → 等同无限制 Shell。
2. DevTools 接口可以注入脚本、读取页面数据、绕过 UI 层限制。
3. 这些能力与「知识管理」无关，没有业务理由开放。

## 代价

- 无法通过 CLI 做任何脚本化扩展。

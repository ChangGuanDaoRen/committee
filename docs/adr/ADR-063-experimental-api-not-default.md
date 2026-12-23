# ADR-063：实验性 API 不进入默认生产路径

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

`Experimental_CreateProcessInSandbox` 虽然是官方文档内容，但明确标记 experimental，
**不**作为默认实现依赖；PoC 走稳定的 AppContainer 接口。

## 理由

实验性 API 可能变更或行为不稳；生产不能建在它上面。

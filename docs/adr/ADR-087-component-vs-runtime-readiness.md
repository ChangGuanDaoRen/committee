# ADR-087：组件级 readiness 与 Runtime 接入级 readiness 分离

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

`native_windows_sandbox_readiness` 只看 12 项隔离证据；
`external_runtime_execution_readiness` 只看 `runtime-integration.json`（真实 Run 经过 Launcher 的证明）。
两者不能互相替代；`production_readiness` 仍由身份/治理/数据保护等维度决定。

## 理由

「组件通过 12 项测试」不等于「Runtime 真的用了它」；「Runtime 跑过一次」也不等于「生产就绪」。

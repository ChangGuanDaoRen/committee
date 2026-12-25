> **历史方案（POC-12.3 更新）**：Engine Bundle 现指 Committee Native Agent Engine 白名单源码，见 ADR-120。

# ADR-112：Agent Engine Bundle 与真实引擎边界

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

Engine Bundle 包含 engineId/version/source repository/commit/file manifest/
SHA-256/license。当前引擎是 `controlled-worker-engine` deterministic fixture，
不是 my-agent Agent Loop。真实 my-agent 接入需要白名单复制和 Model Client
替换，本轮因旧项目只读、无 License 声明和依赖边界未完成，标记
`agent_engine_readiness=agent_engine_not_verified`。

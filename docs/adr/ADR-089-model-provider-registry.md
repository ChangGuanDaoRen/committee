# ADR-089：Model Provider Registry 与 Fake/OpenAI-compatible 分层

- 状态：已实施（POC-12）
- 日期：2026-12-24

## 决策

Provider 由宿主注册；Fake Provider 用于测试/演示，OpenAI-compatible 作为参考实现（HTTPS；test_only 允许回环 HTTP）。
Agent 只引用 providerId；Provider 端点与凭据由宿主配置决定。

## 未解决

真实 Provider Live Smoke 未执行；价格表未配置，成本显示 unknown。

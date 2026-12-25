> **已由 ADR-124 取代**：POC-12.3 已完全退役 my-agent Runtime，不再需要许可证准入判断；保留本 ADR 作为历史记录。

# ADR-119：my-agent 源码准入闸门

- 状态：已实施（POC-12.2）
- 日期：2026-12-24

旧项目无 LICENSE 文件且 package.json 无 license 字段；准入未通过，禁止复制源码，
保留 deterministic fixture，`agent_engine_readiness=not_verified`。

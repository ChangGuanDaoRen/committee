# ADR-054：不持久化 Vault 全文

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

Context Manifest、图谱、WorkPackage 都只存引用 + Hash + 必要元数据；
正文仍在 Vault（经 CLI 读）。成果正文走已有 Artifact Store。

## 理由

1. 第二份权威副本会漂移。
2. SQLite 全库未加密时，正文入库等于明文落盘。

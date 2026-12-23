# ADR-070：Graph 完整性必须显式（partial）

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

图谱 `overview()` 返回 `completeness = { complete, truncatedSources, failedSources, failedDocuments, note }`。
超过每来源 200 文档上限、来源或文档读取失败时，图谱标为 partial。

## 理由

截断或部分失败的结果若标为完整，会误导后续判断（"这个库就这么多笔记"）。
不做假增量（官方 CLI 没有增量接口），但必须让用户知道结果不完整。

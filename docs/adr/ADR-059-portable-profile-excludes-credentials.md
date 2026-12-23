# ADR-059：跨设备 Profile 不包含任何凭据或路径

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

导出只用白名单字段（sourceId / sourceType / displayName / vaultName /
accessMode / capabilities / 项目关联）；递归拒绝禁用键；
导入默认 dry-run，必须逐项确认，默认降级只读。

## 理由

1. 凭据与路径是设备本地的，迁移它们会扩大泄漏面。
2. 新设备必须重新发现 Vault，不能复用旧路径。

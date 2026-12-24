# ADR-107：Execution Build Manifest

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

对 Launcher、Probe、Sandbox Provider、Adapter、Worker、Bridge、Model Broker、
Provider、Runtime Service、Tool Gateway、Artifact Store、Work Service 等安全相关
文件计算固定清单 SHA-256。任何文件变化都使旧 Sandbox/Runtime 证据 stale。

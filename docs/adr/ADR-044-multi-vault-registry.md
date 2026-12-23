# ADR-044：多 Vault 用显式注册表管理

- 状态：已实施（POC-10）
- 日期：2026-12-23

## 决策

用 `Source Registry` 显式登记 Vault（`sourceId` + `vaultName` + 能力 + 写入根），
不扫描磁盘、不自动注册、不猜主 Vault。

## 理由

1. 自动发现会把用户所有 Vault 都变成 Committee 可见范围 → 权限面爆炸。
2. 主 Vault 是用户意图，不能由工具猜测。
3. 显式注册让「哪些库可被 Agent 看到」成为可审计的配置事实。

## 代价

- 用户需要手工配置。
- 新增 Vault 需要改配置并重启/重载。

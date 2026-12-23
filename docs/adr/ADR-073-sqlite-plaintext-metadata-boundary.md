# ADR-073：SQLite 明文元数据边界

- 状态：已实施（POC-11.1）
- 日期：2026-12-23

## 决策

继续如实标记 `sqlite_encryption_unavailable`；不引入 SQLCipher。
边界：Vault 正文不入库；WorkPackage 只存引用/标题/状态/Hash；
Manifest 只存引用与 Hash；Profile 导出不含凭据与路径；指标不含正文与路径。
新增 work-package.db 同样未加密，属于既有边界。

## 理由

不为了「看起来加密」而强行换数据库或引入原生扩展（POC-08 ADR-031 已记录）。
但必须明确哪些数据是明文落盘的，不能声称已加密。

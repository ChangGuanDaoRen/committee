# ADR-029：统一备份用进程内 quiesce + HMAC 签名 Manifest

- 状态：已实施（POC-08）
- 日期：2026-12-22

## 背景

POC-06 只备份 knowledge.db，不覆盖其他 Store，也没有跨 Store 一致性保证。

## 决策

1. 统一备份覆盖 org / journal / runtime / knowledge / auth + Blob + Artifact。
2. 用 SQLite 在线备份 API（不直接复制主文件，避免 WAL 丢数据）。
3. 进程内 quiesce：`acquire()` 阻止新写入，`drain()` 等待在途写。
4. Manifest 记录每个 Store 的 revision 与 schema 版本。
5. HMAC-SHA256 签名规范化 Manifest，密钥由 DPAPI 保护的 KEK 派生。
6. 数据库快照 AES-256-GCM 信封加密。
7. 恢复只做 Staging；Apply 必须人工执行。

## 理由

1. 跨 Store 引用（Run→Artifact、Knowledge→Blob）要求一致快照。
2. 直接复制 SQLite 文件在 WAL 模式下会丢数据或读到撕裂页。
3. 没有签名的 Manifest 无法检测篡改，备份就不可信。
4. 自动 Apply 在恢复失败时会毁掉原始数据。

## 代价

- quiesce 只在本进程内有效，依赖单 Writer 前提。
- 跨 Windows 用户无法恢复（DPAPI 限制）。
- 无自动 Apply，增加人工出错风险。

## 验证

`tests/backup/backup.test.mjs`（24 项）：包括文件篡改、Manifest 篡改、错误密钥、轮换后恢复、非空目标拒绝、quiesce 行为。

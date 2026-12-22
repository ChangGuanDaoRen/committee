# ADR-031：不采用 SQLCipher，如实保留 sqlite_encryption_unavailable

- 状态：已实施（POC-08，评估结论）
- 日期：2026-12-22

## 背景

POC-07 承认 SQLite 数据库本身仍为明文。POC-08 要求评估全库加密可行性。

## 决策

1. 实测确认当前数据库为明文 SQLite（能读到文件头与明文内容）。
2. **不采用 SQLCipher**，状态保持 `sqlite_encryption_unavailable`。
3. 理由：
   - `node:sqlite` 是 Node 内置模块，不接受第三方加密 VFS
   - SQLCipher 需自行编译带 `SQLCIPHER` 宏的原生扩展
   - 编译需 node-gyp + MSVC 工具链（系统级依赖，不自动安装）
   - 引入后需迁移全部既有数据库并处理 WAL/SHM 加密
   - 本机无验证过的构建产物
4. 替代措施：Blob 加密、KEK 持久化、备份加密、目录 ACL。
5. 部署建议（非系统能力）：启用 BitLocker 做磁盘级保护。

## 理由

1. 为追求「全库加密」引入不稳定的原生模块，风险大于收益。
2. 把磁盘加密说成应用级数据库加密是虚假声明。
3. 如实记录 `unavailable` 比假装已加密更安全。

## 代价

- 元数据（表名、主键、索引、审计内容）仍是明文。
- 不能把知识库当密码管理器使用。

## 验证

- `probeSqliteEncryption` 实测：`tests/security/dynamic-posture.test.mjs` DP26–DP29
- `buildSqliteEncryptionReport` 返回 `sqliteEncrypted: false`

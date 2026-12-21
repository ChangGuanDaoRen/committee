# ADR-021：知识内容用信封加密，SQLite 本身不声称已加密

- 状态：已实施（POC-07）
- 日期：2026-12-21

## 背景

POC-06 的 `knowledge.db` 与 Blob 都是明文。

## 决策

1. 内容对象用 Envelope Encryption：每个对象独立 DEK，DEK 由 KEK 包装。
2. AES-256-GCM（标准参数），AAD 绑定 objectId/version/hash/formatVersion/algorithm。
3. Key Provider 三实现：InMemory（testOnly）、Locked（默认拒绝）、DPAPI（Windows）。
4. **明确记录：SQLite 数据库本身未加密，元数据为明文。**
5. 明文旧 Blob 读取时抛 `CRYPTO_PLAINTEXT_DETECTED`，不静默返回。

## 理由

1. 自创密码学必然出错，只用 Node 内置 AES-GCM。
2. AAD 防止密文从对象 A 挪到对象 B 后仍能解密。
3. 把「Blob 加密」说成「数据库加密」是虚假声明，会误导用户以为可以存密码。

## 代价

- 元数据（标题、分类、归属）仍是明文。
- 需要密钥管理，密钥丢失则内容不可恢复。

## 验证

- `CR1`–`CR22`：参数、随机 Nonce、篡改、AAD、轮换、明文检测、路径穿越

# ADR-026：KEK 必须持久化，且只受 DPAPI CurrentUser 保护

- 状态：已实施（POC-08）
- 日期：2026-12-22

## 背景

POC-07 的 `DpapiKeyProvider` 只把受保护的 KEK 放在进程内存。进程退出后，之前加密的 Blob 全部无法解密——数据实际已丢失。

## 决策

1. KEK 由 DPAPI CurrentUser 保护后**持久化到磁盘**（`kek-<keyId>.json`）。
2. 文件格式带 `version / keyId / status / createdAt / protection`。
3. 原子写：tmp + `fsync` + `rename`。
4. 目录 ACL 用 `icacls /inheritance:r /grant:r <user>:(OI)(CI)F`。
5. 密钥状态 `current` / `retired`；轮换后旧密钥保留可解历史数据。
6. DPAPI 不可用、用户变化、文件损坏 → fail-closed，不伪造可用性。
7. 明文 KEK 永不落盘、不进日志与错误信息。
8. 用 `spawn` + stdin 传密钥（`execFile` 不支持 `input` 选项，会静默丢弃）。

## 理由

1. 不持久化 = 数据不可恢复 = 加密没意义。
2. DPAPI CurrentUser 提供「只有当前 Windows 用户能解密」的保证，不需要自管主密码。
3. 原子写 + ACL 是防止半写入与同机其他用户读取的最低要求。

## 代价

- **换 Windows 用户后无法解密**。这是设计选择，不是缺陷。
- 跨设备恢复不可行（需另行设计密钥导出）。
- 文件系统级攻击（同用户下恶意进程）不在防护范围。

## 验证

`tests/crypto/dpapi-key-store.test.mjs`：6 项 `[PLATFORM]` 在本机真实 Windows DPAPI 上运行，包括跨实例恢复、轮换后重启解密、篡改后 fail-closed、ACL 收紧。

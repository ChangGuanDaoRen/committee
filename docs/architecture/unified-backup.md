# 架构：统一备份（POC-08）

## 1. 组件

```
Backup Manager
  ├─ Quiesce Coordinator     阻止新写入、等待在途写
  ├─ Store Adapters          每个 Store 的 backupTo()
  ├─ Blob Walker             内容寻址目录复制
  ├─ Manifest Builder        规范化 + SHA-256
  ├─ HMAC Provider           DPAPI 派生密钥签名
  └─ Restore Staging         校验 → 解密 → schema 检查
```

## 2. 备份时序

```
acquire()               ← 阻止新写入
  ↓
drain()                 ← 等待 acquire 前的在途写
  ↓
for each store:
  store.backupTo(tmp)   ← SQLite 在线备份 API（WAL 安全）
  encryptContent()      ← AES-256-GCM
  sha256File()
  ↓
for each blob root:
  copy + sha256
  ↓
buildManifest()
  ↓
hmacProvider.sign(canonicalJson(manifest))
  ↓
write manifest.json
  ↓
release()
```

## 3. 恢复时序（Staging）

```
read manifest.json
  ↓
check manifestVersion
  ↓
hmacProvider.verify()   ← 无签名则 hmacVerified=false
  ↓
for each file:
  check exists
  check size
  check sha256
  ↓
decrypt database snapshots
  ↓
open each db:
  check user_version
  check integrity_check
  ↓
return { applied: false }
```

**校验阶段失败 → 不产出任何数据库文件。**

## 4. 为什么两阶段

直接覆盖现有数据的风险：

- 恢复失败 → 原始数据已毁
- 恢复成功但内容不对 → 无法回滚

两阶段把「验证」和「应用」分开，应用必须人工执行。

## 5. 已知缺口

| 缺口 | 说明 |
|---|---|
| 多进程写入不受 quiesce 约束 | 依赖单 Writer 前提 |
| 无跨 Store 引用校验 | 恢复后不检查 Run→Artifact、Knowledge→Blob |
| 无自动 Apply | 有意设计 |
| 无断电测试 | 原子写覆盖文件级，多文件整体未验证 |
| 跨用户恢复不可行 | DPAPI CurrentUser |

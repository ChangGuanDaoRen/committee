# 架构：Apply Restore 与回滚（POC-09）

## 1. 为什么不能逐个覆盖文件

逐个覆盖数据库文件的问题：

- 覆盖到一半失败 → 部分新、部分旧 → 结构不一致
- 无法回滚（旧文件已被覆盖）
- 数据库文件与 Blob/Artifact 的引用关系可能错位

## 2. 版本化目录 + 原子切换

```
<dataDir>/
  org.db, runtime.db, ...      ← 当前活动数据
  .versions/
    pre-restore-<ts>-<rand>/   ← Pre-Restore Backup
    staging-<ts>-<rand>/       ← 已验证的恢复数据
    active-<ts>-<rand>/        ← 切换瞬间的旧数据（临时）
    previous-<ts>-<rand>/      ← 归档的旧数据（永久保留）
    restore-intent.json
    restore-completed.json
```

切换用 `rename`（同分区内原子）：

```
1. dataDir/* → active-<ts>/
2. staging-<ts>/* → dataDir/
3. active-<ts>/ → previous-<ts>/
```

## 3. 九步流程与失败点

| 步 | 名称 | 失败后果 |
|---|---|---|
| 1 | 确认校验 | 拒绝，不动任何数据 |
| 2 | Preflight | 拒绝，不动任何数据 |
| 3 | Pre-Restore Backup | 拒绝，旧数据原位 |
| 4 | Staging 校验 | 拒绝，旧数据原位 |
| 5 | 完整性审计 | 拒绝，旧数据原位 |
| 6 | Restore Intent | 拒绝，旧数据原位 |
| 7 | 目录切换 | **回滚已移动文件** |
| 8 | 恢复后验证 | 报告 `previousDir` 与 Pre-Restore Backup ID |
| 9 | RestoreCompleted | 成功 |

**关键：第 1–6 步失败时数据一个字节都没动。**
第 7 步失败时逐个 `rename` 回原位。
第 8 步失败时数据已就位但有问题，因此明确告诉用户旧数据在哪。

## 4. 确认机制

必须同时满足：

1. `apply: true`（显式 `--apply`）
2. `confirmation === backupId`（完全一致）
3. Preflight 通过（无活动 Run、无运行容器）
4. Pre-Restore Backup 已完成（传入或现场创建）

不能仅凭环境变量启用。
不能没有参数时默认恢复。
不能路径穿越。
不能恢复到系统目录。

## 5. 路径安全

`assertSafeDataDir` 拒绝：

- 盘符根（`C:\`）
- 文件系统根（`/`）
- `C:\Windows` / `C:\Program Files` / `C:\ProgramData` / `C:\Users\Default`
- 不是目录的路径

## 6. 已知限制

| 限制 | 说明 |
|---|---|
| 无跨设备恢复 | DPAPI CurrentUser |
| 无断电测试 | 文件级原子写已覆盖，多文件整体一致性未验证 |
| 无自动清理 | `previous-*` 永久保留（有意：不删用户数据） |
| 需要停机 | Preflight 要求无活动 Run |
| 同分区前提 | `rename` 跨分区会失败（需复制，未实现） |

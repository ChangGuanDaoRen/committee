# POC-09：运维手册

> 最后核实：2026-12-22
> 当前 Readiness：`security_ready_for_review`

---

## 1. 日常检查

```bash
npm run ops:status        # 一次性汇总：Runtime / Recovery / Sandbox / 完整性 / 就绪度
npm run security:posture  # 动态安全状态（16 项检查 + evidence）
npm run root:status       # Root 状态
npm run docker:verify     # Docker 隔离验证
```

`ops:status` 输出示例：

```
Runtime:
  Run 总数                       0
  未完成 Run                      0
  outcome_unknown              0
  Outbox 总数                    0
  过期 Lease                     0

Recovery:
  孤儿 Outbox                    0

Sandbox:
  Docker 可用                    NO (not_installed)
  Worker 容器化                   implemented_not_verified
  说明                           DOCKER_INTEGRATION_NOT_RUN

完整性:
  结论                           通过
  错误 / 警告                      0 / 0
  是否修复                         否（只报告）

安全就绪度:
  Readiness                    security_ready_for_review
  Root                         NOT ENROLLED
  SQLite 加密                    sqlite_encryption_unavailable
```

---

## 2. Run Recovery

### 2.1 只读扫描（默认）

```bash
npm run recovery:scan -- --home <数据目录>
```

输出五种决策：

| 决策 | 含义 | 是否自动处理 |
|---|---|---|
| `terminal_reconciled` | Run 已终态，只需收尾 Outbox | 是（`--apply` 下） |
| `mark_outcome_unknown` | 执行结果不确定 | 标记，**不重试** |
| `retry_safe_dispatch` | 无任何派发证据 | 标记 `retryable` |
| `require_manual_review` | 需人工判断 | 否 |
| `resume_monitoring` | Worker 仍存活 | 否（继续观察） |

### 2.2 执行安全动作

```bash
npm run recovery:scan -- --home <数据目录> --apply
```

**只有明确安全的动作会执行**：

- `outbox_acknowledged`（终态 Run 的 Outbox 收尾）
- `marked_retryable`（无派发证据）
- `marked_outcome_unknown`（补写事件 + 标记 Outbox）

**永远不会自动执行**：重跑 `outcome_unknown` 或 `require_manual_review` 的 Run。

### 2.3 人工处理 `outcome_unknown`

1. 查 `ops:status` 或 Operations Center 确认哪些 Run 是 `outcome_unknown`
2. 检查容器/Worker 是否真的没执行过（看 stderr、日志）
3. 如果确认**完全没执行**，可以人工把 Outbox 改成 `retryable` 并重新派发
4. 如果无法确认，保持 `outcome_unknown`，不要重试

**注意**：本系统不提供「强制改判」命令。这是有意的——不确定的执行不能自动变成确定。

---

## 3. 备份

### 3.1 创建

```bash
npm run backup:create -- --home <数据目录> [--target <备份目录>]
```

输出：backupId / 目录 / 加密 / HMAC / Store 数 / 文件数 / 总大小。

### 3.2 校验

```bash
npm run backup:verify -- --home <数据目录> --backup <备份目录>
```

会做：Manifest 校验 → HMAC → 逐文件 SHA-256 → 解密 → schema 与 integrity 检查。

### 3.3 恢复演练（不改动真实数据）

```bash
npm run restore:staging -- --home <数据目录> --backup <备份目录> --staging <临时目录>
```

**只恢复到 staging，不覆盖现有数据。**

---

## 4. Apply Restore（高风险）

### 4.1 前置条件

1. **停止服务**（控制台、Worker、任何写入进程）
2. 确认无未完成 Run（`npm run ops:status`）
3. 确认无运行中容器
4. 已有可用的备份

### 4.2 执行步骤

```bash
# 1. 记录当前状态
npm run ops:status -- --home <数据目录>

# 2. 创建 Pre-Restore Backup（在关闭服务前）
npm run backup:create -- --home <数据目录> --target <pre-backup-dir>

# 3. 校验目标备份
npm run backup:verify -- --home <数据目录> --backup <目标备份目录>

# 4. 确认没有活动 Run
npm run ops:status -- --home <数据目录>

# 5. 执行 Apply Restore（需要完全一致的 Backup ID）
node -e "
import('./src/backup/restore-applier.mjs').then(async ({ createRestoreApplier }) => {
  const a = createRestoreApplier({ dataDir: '<数据目录>', ... });
  await a.applyRestore({
    backupRoot: '<目标备份目录>',
    confirmation: '<Backup ID>',   // 必须完全一致
    apply: true,
  });
});
"
```

**本系统不提供 `npm run restore:apply` 一键命令。**
这是有意的：Apply Restore 的每个参数都必须人工确认。

### 4.3 失败处理

| 失败点 | 后果 | 处理 |
|---|---|---|
| 确认校验 | 数据未动 | 检查 Backup ID |
| Preflight | 数据未动 | 停掉 Run / 容器 |
| Pre-Restore Backup | 数据未动 | 检查磁盘空间 |
| Staging 校验 | 数据未动 | 检查备份完整性 |
| 完整性审计 | 数据未动 | 查看 findings |
| 目录切换 | **已回滚** | 检查文件权限 |
| 恢复后验证 | 数据已就位但有问题 | 用 `previousDir` 或 Pre-Restore Backup 回退 |

**任何失败都不会删除旧数据。** 旧数据在 `<dataDir>/.versions/previous-*`。

### 4.4 回退

```bash
# 查看版本目录
ls <dataDir>/.versions/

# 手动回退：把 previous-* 的内容移回 dataDir
```

---

## 5. 完整性审计

```bash
# 通过 ops:status 查看摘要
npm run ops:status -- --home <数据目录>
```

或在 Operations Center 的「完整性审计」卡片查看详细 findings。

**审计只报告，不修复。** 引用缺失必须人工处理：

| 问题 | 处理 |
|---|---|
| Membership 指向不存在的 Principal | 检查是否导入不完整 |
| Outbox 指向不存在的 Run | 孤儿命令，可标记 `dead_letter` |
| Knowledge Item 指向不存在的 Blob | 从备份恢复 Blob，或归档该 Item |
| Root 已注册但无 active 凭据 | 用另一把 Passkey 登录并注册新凭据 |

---

## 6. Docker 环境准备

```bash
# 1. 安装 Docker Desktop（需你操作）
# 2. 拉取镜像
docker pull node:26-alpine

# 3. 固定 digest
docker inspect --format '{{index .RepoDigests 0}}' node:26-alpine

# 4. 隔离验证
node scripts/docker-verify.mjs --image '<digest>'

# 5. 集成测试
COMMITTEE_DOCKER_IMAGE='<digest>' npm run test:docker
COMMITTEE_WORKER_IMAGE='<digest>' npm run test:docker-worker
```

---

## 7. 常见问题

### Q: `ops:status` 显示 Docker 不可用

正常。本机未安装 Docker。生产 Runtime 会 fail-closed，不会退化成本机进程。

### Q: 有 Run 卡在 `outcome_unknown`

这是正确行为。检查容器是否真的执行过；无法确认就保持不动。

### Q: 完整性审计报错

先看 findings 的 `code` 与 `message`。审计不修复，必须人工处理。

### Q: 备份校验失败（HMAC）

备份可能被篡改，或换过 Windows 用户（DPAPI 密钥不可用）。**不要恢复这个备份。**

### Q: 想改 Root

不提供。若所有 Passkey 丢失，需要重新设计恢复方案（见
`docs/security/poc-09-passkey-redundancy.md` 第 6 节）。

---

## 8. 需要用户亲自完成的事

| 事项 | 命令 |
|---|---|
| 安装 Docker（若要验证隔离） | 手动安装 |
| Root Enrollment | `npm run root:enroll -- begin` |
| 注册第二把 Passkey | 通过控制台或 CLI |
| 决定正式治理制度 | 提供 7 项制度参数 |
| 决定 LICENSE | 选择许可证 |
| 真实数据 Apply Restore | 按第 4 节步骤，人工执行 |

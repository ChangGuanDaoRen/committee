# POC-10 运维手册：Obsidian CLI 与知识管理

> 最后核实：2026-12-23
> 本机实测：CLI `1.16.2 (installer 1.15.1)`，`ready`，101 命令，1 Vault
> 已登记来源：`vault-main` → Vault `vault`（`read_only`；宿主路径只在本机事实库记录，不入库）

## 1. 先看状态

```bash
npm run obsidian:status          # CLI 状态（版本、命令数、Vault 数）
npm run obsidian:vaults          # 列出 Vault 名称（不含路径）
npm run obsidian:capabilities    # 逐命令能力（依据实际 help 输出）
npm run instance:status          # 数据目录锁状态
npm run knowledge:sources        # 已注册来源（需本机配置）
```

## 2. 注册知识来源

创建 `data/knowledge-sources.json`（`data/` 已被 `.gitignore` 覆盖，本机配置不进仓库）：

```json
{
  "sources": [
    {
      "sourceId": "vault-main",
      "sourceType": "obsidian_vault",
      "vaultName": "vault",
      "displayName": "主知识库",
      "accessMode": "read_only",
      "capabilities": { "read": true, "search": true, "backlinks": true,
                        "create": false, "append": false, "update": false }
    }
  ],
  "projects": []
}
```

规则：

- `sourceId` 小写字母/数字/_/-，3–64 位
- `vaultName` 必须是 `obsidian vaults` 里的**精确名称**，大小写敏感（`Vault` 会被拒为 `OBSIDIAN_VAULT_UNKNOWN`）
- 默认只读；要写入必须 `accessMode: "agent_write"` 且逐项声明 `create/append/update`
- 写入根默认 `98-Agent-Drafts/` 与 `06-Logs/Agent-Reports/`（后者本机尚未创建）
- 不写宿主绝对路径（路径只记本机事实库，不写进配置与仓库）
- 不自动注册：必须人工填写，不扫描磁盘、不猜主 Vault

### 2.1 本机已登记状态（2026-12-23 实测）

| 项 | 值 |
|---|---|
| Vault 宿主路径 | 本机事实库记录（仓库不写绝对路径） |
| Vault 名（精确） | `vault` |
| Obsidian 注册 | `obsidian vaults` 仅 1 个 vault，`cli: true` |
| 目录 | `00-Inbox`、`03-Projects`、`98-Agent-Drafts`、`99-Archive`（`folders` 计 5，含根 `/`） |
| 笔记数 | 0 个 `.md`（建库当天空库） |
| 来源登记 | `vault-main` / `read_only` / 读 搜 反链 = Y，建 追加 改 = N / `projects: []` |
| `.obsidian` | 4 个文件（`app.json`、`appearance.json`、`core-plugins.json`、`workspace.json`），本系统只读不改 |

同一时间的验证读数：

```
npm run knowledge:sources                                  → vault-main (obsidian_vault, read_only)  Vault=vault
node scripts/knowledge-query.mjs status --source vault-main → Vault 可解析 YES / CLI ready / 1.16.2
node scripts/knowledge-query.mjs list   --source vault-main → 0 篇
node scripts/knowledge-query.mjs search --source vault-main --query test → 没有匹配
npm run knowledge:graph                                    → nodeCount 0 / sourceCount 0 / completeness.complete true
```

读法：

- 空库不等于故障：`completeness.complete = true` 只说明「没有截断、没有读取失败」，不代表库里有内容。
- 以上只验证**读**链路；真实写入仍为 `live_write_not_verified`（`obsidian:live-smoke` 未运行）。
- Obsidian CLI **没有建目录命令**（101 个命令中无 `mkdir`、`folder:create`、`createfolder`），`98-Agent-Drafts` 等目录必须由人工在 Obsidian 里创建。
- `data/knowledge-sources.json` 被 `.gitignore` 忽略，其他 agent 从仓库里看不到它；换机器或换 agent 时按本节重建并重跑上面的读数。

## 3. 查询知识

```bash
npm run knowledge:sources
npm run knowledge:search -- --source vault-main --query "项目"
```

## 4. 修改提案流程

1. Agent 调用 `knowledge.document.propose_update`（返回 `proposalId`，状态 `pending`）
2. 人工审阅后在控制台或通过门面批准（`approved`）
3. 应用时重新读取文件并比对 `baseContentHash`
   - 不一致 → `KNOWLEDGE_SOURCE_VERSION_CONFLICT`，提案转 `stale`，**原文不动**
4. 写入后重新读取比对 `proposedContentHash`
   - 不一致 → `failed`，不重试
5. 成功 → `applied`

**不要手工改数据库里的提案状态**：那会绕过 CAS 与审批。

## 5. 实例锁

```bash
npm run instance:status  -- --home <数据目录>
npm run instance:inspect -- --home <数据目录>
```

需要恢复时：

```bash
npm run instance:recover -- --home <数据目录> --confirm-instance-id <ID>
# PID 仍存活时再加 --force（先确认它不是正在运行的实例）
```

注意：

- 工具不会杀进程
- 不会自动接管
- 记录损坏时确认 ID 是 `(missing)`

## 6. 常见问题

### Q: `obsidian:status` 显示 `obsidian_app_unavailable`

CLI 存在但 Obsidian 桌面应用未运行。启动 Obsidian 后重试。
本系统不自动启动应用、不启动多个实例。

### Q: `obsidian:status` 显示 `obsidian_cli_incompatible`

CLI 缺少必需命令（版本差异）。查看 `obsidian:capabilities` 里的 `missingRequired`。
**不会退化到文件系统读写**。

### Q: 写入报 `OBSIDIAN_CLI_PAYLOAD_TOO_LARGE`

内容超过 8000 字节。拆分内容或缩短，不要试图绕过 CLI。

### Q: 提案应用报 `KNOWLEDGE_SOURCE_VERSION_CONFLICT`

文件在你提案之后被改过（用户编辑、Sync）。
重新读取当前内容，重新提案。

### Q: 启动报 `INSTANCE_LOCK_HELD`

另一个实例正在使用该数据目录。确认它在运行就不要启第二个。
若确认是残留，按第 5 节人工恢复。

### Q: 启动报 `INSTANCE_LOCK_CORRUPT`

锁目录存在但记录缺失/损坏。`instance:inspect` 查看，确认后用 `--confirm-instance-id (missing)` 恢复。
如果无法判断归属，**不要删**，先备份整个数据目录再排查。

## 7. 本阶段的安全事实

- Root：`NOT ENROLLED`
- 正式治理规则：`NOT ACTIVATED`
- 真实数据导入：`PRODUCTION IMPORT LOCKED`
- OS 级执行隔离：**未验证** → 不开放真实 Shell/MCP/网络工具
- SQLite 加密：`sqlite_encryption_unavailable`（明文，如实记录）
- Docker：`DOCKER_INTEGRATION_NOT_RUN`（本阶段不使用 Docker）

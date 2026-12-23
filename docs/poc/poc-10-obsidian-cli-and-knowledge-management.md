# POC-10：Obsidian 官方 CLI 集成、统一知识管理与本机运行保障

> 日期：2026-12-23
> 基线：`8a83726bf27e375bd23b3eda010f55646947c7a1`（POC-09）
> 分支：`feat/poc-10-obsidian-cli-knowledge-management`
>
> **Root：`NOT ENROLLED`**
> **正式治理规则：`NO FORMAL GOVERNANCE RULE ACTIVATED`**
> **真实数据导入：`PRODUCTION IMPORT LOCKED`**
> **Docker：`DOCKER_INTEGRATION_NOT_RUN`（本阶段完全不使用 Docker）**
> **Worker 容器化：`implemented_not_verified`（POC-09 遗留，不再推进）**
> **Obsidian CLI：`ready`（1.16.2 / installer 1.15.1 / 101 命令 / 1 Vault）**
> **真实 Vault 写入：未验证（`knowledge_write_not_verified`）**
> **SQLite：`sqlite_encryption_unavailable`**

---

## 1. 阶段总结

完成：

- **单实例数据目录锁**（默认开启，含遗留锁检测与人工恢复）
- **Obsidian 官方 CLI Adapter**（命令白名单、参数校验、输出解析、能力探测、Vault 目录）
- **统一知识管理层**（来源注册表、来源服务、项目注册表）
- **Agent 知识工具**（17 个，全部经 Tool Gateway）
- **修改提案 + CAS**（提案、批准、应用、Hash 冲突拒绝）
- **Server API + 控制台视图**（Knowledge Sources / Obsidian / Projects / Proposals / Instance / Readiness）
- **11 个就绪度维度**（真实探测）
- **测试**：1140 项 / 1123 pass / 0 fail / 17 skip（全部为 POC-08/09 Docker）
- **演示**：19 组全部通过，含真实 CLI 只读 smoke test

未完成（如实）：

- 真实 Vault 的写入链路验证（不允许写用户 Vault；只用合成 CLI 验证）
- 跨设备/跨用户 Vault 配置同步
- 批量写入（本阶段明确不提供全 Vault 改写）
- 向量检索 / RAG（本阶段刻意不做）

---

## 2. CLI 集成

### 2.1 实测事实

| 项 | 读数 |
|---|---|
| CLI 版本 | `1.16.2 (installer 1.15.1)` |
| 命令总数 | 101（`help` 解析） |
| Vault 数 | 1 |
| 必需命令缺失 | 无 |
| CLI 侧存在但本系统禁止 | 62 个 |
| 状态 | `ready` |

### 2.2 支持的命令

只读 26 个：`version` `help` `vaults` `vault` `files` `folders` `folder` `file` `read`
`search` `search:context` `backlinks` `links` `unresolved` `orphans` `deadends` `outline`
`tags` `tag` `properties` `property:read` `tasks` `templates` `template:read` `wordcount`

受控写 8 个：`create` `append` `prepend` `property:set` `property:remove` `task`
`daily:append` `daily:prepend`

### 2.3 禁止的命令（62 个）

`delete` `move` `rename` `trash`、`history*`、`sync*`、`diff`、
`plugin*`、`theme*`、`snippet*`、`reload` `restart`、
`open` `workspace` `tabs` `recents`、`eval` `dev:*`、
`command` `commands` `hotkey` `hotkeys`、`base:*` `bases`、
`bookmark` `bookmarks` `search:open` `template:insert`

### 2.4 Runner

- `spawn(shell: false)`，argv 数组，不接受路径形式可执行文件
- 超时 20s（SIGTERM → 2s → SIGKILL）
- stdout 4 MB / stderr 256 KB 上限
- UTF-8 强制解码
- 退出码非零映射为稳定错误码（含 `APP_UNAVAILABLE` / `CLI_INCOMPATIBLE` 分类）

### 2.5 输出解析

- JSON / TSV / CSV / 纯文本 / Markdown
- 空结果识别：`No X found.`、`[]`
- 解析失败保留原始输出并标 `parse_confidence = raw`（不伪造字段）

### 2.6 实际验证范围

| 项 | 状态 |
|---|---|
| 真实 CLI `version` / `help` / `vaults` | **已验证**（只读） |
| 真实 CLI Vault 内读取 / 列表 | **已验证**（只读，1 个文档） |
| 真实 CLI 写入 | **未验证**（禁止写用户 Vault） |
| 合成 CLI 全链路（读+写+提案） | 已验证 |

---

## 3. Knowledge Management

### 3.1 Source Registry

- `sourceId` 规则：`^[a-z0-9][a-z0-9_-]{2,63}$`
- 两种类型：`obsidian_vault` / `external_repository`
- 能力如实声明；只读来源强制 `create/append/update = false`
- 外部仓库强制只有 `read`
- 写入根默认 `98-Agent-Drafts/` + `06-Logs/Agent-Reports/`

### 3.2 Vault Registry

- 只经 `obsidian vaults verbose` 发现
- 精确名称匹配；同名歧义拒绝
- 对外只返回名称与「路径已知」布尔值

### 3.3 Project Registry

- `projectId` + `primarySourceId` + `relatedSourceIds`
- 注册时校验来源存在
- 支持跨 Vault 项目

### 3.4 搜索与元数据

- 搜索：CLI 原生，`format=json`
- 标签：`tags format=json`
- 属性：`properties format=json`
- 链接：`links`（带 `(unresolved)`）、`backlinks`、`unresolved`、`orphans`、`deadends`

### 3.5 文档引用

`{ sourceId, path, contentHash, title, modifiedAt, properties }`

---

## 4. Agent 工具（17 个）

| 工具 | 风险 | Action |
|---|---|---|
| `knowledge.source.list` | low | knowledge.source.read |
| `knowledge.source.status` | low | knowledge.source.read |
| `knowledge.vault.list` | low | knowledge.source.read |
| `knowledge.search` | low | knowledge.document.read |
| `knowledge.read` | low | knowledge.document.read |
| `knowledge.list` | low | knowledge.document.read |
| `knowledge.project.list` | low | knowledge.source.read |
| `knowledge.project.get` | low | knowledge.source.read |
| `knowledge.project.search` | low | knowledge.document.read |
| `knowledge.links.backlinks` | low | knowledge.document.read |
| `knowledge.links.outgoing` | low | knowledge.document.read |
| `knowledge.links.unresolved` | low | knowledge.document.read |
| `knowledge.audit.list` | low | knowledge.audit.read |
| `knowledge.document.create` | medium（需审批） | knowledge.document.create |
| `knowledge.document.append` | medium（需审批） | knowledge.document.append |
| `knowledge.document.propose_update` | medium（需审批） | knowledge.change.propose |
| `knowledge.document.apply_update` | high（需审批） | knowledge.change.apply |

权限链：ActorContext → Mandate（action + toolId + dataDomains）→ 来源能力 → 路径白名单 → 审批 → CAS。

**POC-10 补强**：Mandate 的 `toolIds` 之前只约束 `tool.*` 动作；
知识工具是 `knowledge.*`，会出现「授权 action = 授权该 action 下所有工具」。
现已扩展到非工具域动作（KT6 验证）。

---

## 5. 单实例锁

- `mkdir` 原子竞争
- `instance.json`：instanceId / pid / processStartedAt / createdAt / heartbeatAt / applicationVersion / dataDirIdentity
- 心跳默认 20s，Lease 60s
- 状态五值：`free` / `held` / `held_stale_heartbeat` / `stale` / `corrupt`
- 不自动接管；人工恢复必须精确 Instance ID；PID 存活需 `--force`
- `inspect()` 不返回绝对路径

集成：`openCommittee` 默认开锁，开锁在打开 Store 之前，释放放在 `close()` 最后。

---

## 6. 测试报告

| 测试类别 | Tests | Pass | Fail | Skip |
|---|---:|---:|---:|---:|
| CLI Runner + Command Policy + Capabilities + Vault + Adapter | 57 | 57 | 0 | 0 |
| Knowledge Source Service（来源/只读/写入/提案/CAS） | 40 | 40 | 0 | 0 |
| Agent Tools（经真实 Gateway） | 29 | 29 | 0 | 0 |
| Instance Lock | 24 | 24 | 0 | 0 |
| Server API（知识来源） | 11 | 11 | 0 | 0 |
| Server / UI（既有 + 新增视图） | 41 | 41 | 0 | 0 |
| Security（既有） | 72 | 72 | 0 | 0 |
| **Full Regression** | **1140** | **1123** | **0** | **17** |

Docker Skip（17 项，全部来自 POC-08/09，不计入 POC-10 成功）：

| 文件 | 数量 | 原因 |
|---|---:|---|
| `tests/sandbox/docker-integration.test.mjs` | 15 | `DOCKER_INTEGRATION_NOT_RUN` |
| `tests/docker/docker-worker-adapter.test.mjs` | 2 | 需 `COMMITTEE_WORKER_IMAGE` |

---

## 7. 安全状态

| 项 | 状态 |
|---|---|
| Root | `NOT ENROLLED` |
| 治理 | `NO FORMAL GOVERNANCE RULE ACTIVATED` |
| Production Import | `PRODUCTION IMPORT LOCKED` |
| Obsidian CLI | `ready`（1.16.2） |
| Vault 注册 | 演示/测试使用合成 Vault；**本机真实 Vault 未注册** |
| 是否修改真实笔记 | **否**（只读 smoke test：version/help/vaults） |
| Agent 写权限 | 仅白名单目录 + 审批；已有笔记需提案 + CAS |
| OS 级隔离 | **未验证** → 不开放真实 Shell/MCP/网络工具 |
| SQLite 加密 | `sqlite_encryption_unavailable` |
| Docker | `DOCKER_INTEGRATION_NOT_RUN` |

---

## 8. 复现

```bash
npm run obsidian:status
npm run obsidian:vaults
npm run obsidian:capabilities
npm run test:obsidian
npm run test:knowledge-source
npm run test:knowledge-tools
npm run test:instance
npm run poc10
```

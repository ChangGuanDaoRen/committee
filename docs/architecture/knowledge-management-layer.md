# 架构：统一知识管理层

> 最后核实：2026-12-23

## 1. 三个概念不能混

| 概念 | 解决什么 | 存储 |
|---|---|---|
| **Knowledge Source Registry** | 文档**在哪**（哪个 Vault / 哪个外部仓库） | 本机配置（不提交 Git） |
| **Knowledge Domain**（POC-06） | 知识**属于谁**、什么分类、谁能访问 | `knowledge.db` 六类空间 |
| **Obsidian CLI Adapter** | **怎么**读写 Vault | 无状态，调用官方 CLI |

外部 Vault 是内容来源，不改变 Knowledge Domain 的六类空间与访问控制。

## 2. 来源能力如实声明

```js
{
  sourceId: 'obsidian-main',
  sourceType: 'obsidian_vault',
  vaultName: '...',          // CLI 中的精确名称
  accessMode: 'read_only' | 'agent_write',
  capabilities: {
    read: true, search: true, backlinks: true,
    create: false, append: false, update: false
  }
}
```

硬规则：

- `read_only` 来源的 `create/append/update` 一律强制 `false`，即使配置里写了 true。
- 外部仓库（`external_repository`）只有 `read`，其余强制 `false`。
- 不虚报能力：未声明即 `false`。

## 3. 文档引用

```js
{
  sourceId,       // 稳定来源 ID（Committee 定义，不等于 Vault 名）
  path,           // Vault 内精确相对路径
  contentHash,    // SHA-256（读取时计算）
  title, modifiedAt, properties
}
```

不使用文件名作为正式定位（不同目录可能同名），一律 `sourceId + path`。

## 4. 搜索

- 搜索后端是 Obsidian CLI 原生搜索（不复制全文建第二套索引）。
- 返回结果先经来源能力检查，再经 Knowledge Policy Gate。
- 无结果时识别 `No matches found.` 与 `[]` 两种形态，都不当作解析失败。
- 不返回无权文档的计数（避免通过总数侧信道泄漏）。

Committee 侧只缓存轻量元数据（路径、标题、Hash、时间），**正文默认不入 SQLite**。

## 5. 写入分级

| 级别 | 目录 | 能力 |
|---|---|---|
| A. Agent Draft | `98-Agent-Drafts/` | 仅创建（不覆盖已有文件） |
| B. Agent Managed | `06-Logs/Agent-Reports/` | 创建 + 追加 |
| C. 已有用户笔记 | 任意 | **只能提案**，批准后 CAS 应用 |

目录匹配是**前缀 + 边界**（`isPathUnderRoot`），`98-Agent-Drafts-evil/` 不算命中。

## 6. 修改提案（CAS）

```
propose:  读取当前内容 → 记 baseContentHash → 存提案（pending）
approve:  pending → approved（记录批准人）
apply:    approved → 重新读取 → 比对 baseContentHash
            ├─ 不一致 → stale + KNOWLEDGE_SOURCE_VERSION_CONFLICT（拒绝）
            └─ 一致   → CLI 写入 → 重新读取 → 比对 proposedContentHash
                          ├─ 不一致 → failed（拒绝，不重试）
                          └─ 一致   → applied
```

**为什么必须 CAS**：Obsidian 与用户随时可能改文件，Sync 也可能在后台改。
提案是基于「某一刻的内容」写的，若期间文件变了，直接覆盖就是数据丢失。

## 7. 大文件

命令行参数有长度上限。`MAX_OBSIDIAN_CLI_WRITE_BYTES = 8000`（保守值）。

超限行为：

- 不截断
- 不分块写已有文件
- 不绕过 CLI 直接写 Vault
- 返回 `KNOWLEDGE_CONTENT_TOO_LARGE`/`OBSIDIAN_CLI_PAYLOAD_TOO_LARGE`

## 8. 权限链

```
ActorContext（服务端 Session）
  → Mandate（action + toolId + dataDomains）
  → Source capability（read/search/create/append/update）
  → Path whitelist（draft/managed roots）
  → Proposal approval（仅 update）
  → CAS（仅 update）
```

任一层失败都拒绝。Root / 主席 / 管理员身份不自动绕过任何一层。
